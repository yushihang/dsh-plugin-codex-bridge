#!/usr/bin/env python3
"""Offline tests for the codex2dsh desktop relay client (task + list paths)."""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
RELAY = HERE / 'relay.py'


def run(*args, timeout=15):
    return subprocess.run([sys.executable, str(RELAY), *args], capture_output=True, text=True, timeout=timeout)


class RelayTaskTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.inbox = self.root / 'inbox'
        (self.inbox / 'receipts').mkdir(parents=True)
        self.workspace = self.root / 'workspace'
        self.workspace.mkdir()
        self.text_file = self.root / 'task.md'
        self.text_file.write_text('实现并验证这个任务。\n', encoding='utf-8')
        self.write_index(['task'])

    def tearDown(self):
        self.tmp.cleanup()

    def write_index(self, capabilities, items=None):
        index = {
            'generatedAt': 123,
            'count': len(items or []),
            'capabilities': capabilities,
            'items': items or [],
        }
        (self.inbox / 'sessions.json').write_text(json.dumps(index), encoding='utf-8')

    def task_args(self, request_id='task-1', workspace=None, title='标题'):
        args = ['task', '--dir', str(self.inbox), '--id', request_id,
                '--workspace', str(workspace or self.workspace), '--text-file', str(self.text_file)]
        if title is not None:
            args += ['--title', title]
        return args

    def test_task_publishes_complete_request_when_host_does_not_answer(self):
        result = run(*self.task_args(), '--timeout', '0.2')
        self.assertEqual(result.returncode, 2, result.stderr)
        request = json.loads((self.inbox / 'task-1.json').read_text(encoding='utf-8'))
        self.assertEqual(request['kind'], 'task')
        self.assertEqual(request['workspace'], str(self.workspace.resolve()))
        self.assertEqual(request['title'], '标题')
        self.assertEqual(request['text'], '实现并验证这个任务。\n')
        self.assertEqual(request['mode'], 'queue')
        self.assertEqual(request['id'], 'task-1')
        self.assertEqual(request['from'], 'codex')
        self.assertNotIn('model', request)
        self.assertNotIn('reasoningEffort', request)
        # Same id and content reuses the pending request instead of creating another one.
        again = run(*self.task_args(), '--timeout', '0.2')
        self.assertEqual(again.returncode, 2)
        self.assertIn('existing-request-reused', again.stdout)
        self.assertEqual(json.loads((self.inbox / 'task-1.json').read_text(encoding='utf-8')), request)

    def test_existing_accepted_receipt_is_returned_without_republishing(self):
        text = self.text_file.read_text(encoding='utf-8')
        receipt = {
            'ok': True, 'accepted': True, 'kind': 'task', 'id': 'task-1',
            'sessionId': 'session-123', 'workspaceId': 'workspace-1',
            'workspacePath': str(self.workspace.resolve()), 'title': '标题',
            'textSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
        }
        (self.inbox / 'receipts' / 'task-1.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run(*self.task_args())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('session-123', result.stdout)
        self.assertFalse((self.inbox / 'task-1.json').exists())

    def test_reusing_an_id_for_a_different_task_is_rejected(self):
        receipt = {
            'ok': True, 'accepted': True, 'kind': 'task', 'id': 'task-1',
            'sessionId': 'session-123', 'workspaceId': 'workspace-1',
            'workspacePath': '/some/other/workspace', 'title': '标题',
            'textSha256': '0' * 64,
        }
        (self.inbox / 'receipts' / 'task-1.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run(*self.task_args())
        self.assertEqual(result.returncode, 1)
        self.assertFalse((self.inbox / 'task-1.json').exists())

    def test_unsupported_host_writes_no_request(self):
        self.write_index([])
        result = run(*self.task_args())
        self.assertEqual(result.returncode, 2)
        self.assertIn('unsupported-host', result.stdout)
        self.assertFalse((self.inbox / 'task-1.json').exists())

    def test_bad_ids_and_missing_workspaces_are_rejected(self):
        bad_id = run('task', '--dir', str(self.inbox), '--id', '../escape', '--workspace',
                     str(self.workspace), '--text-file', str(self.text_file))
        self.assertEqual(bad_id.returncode, 2)
        self.assertFalse((self.inbox.parent / 'escape.json').exists())
        missing = run('task', '--dir', str(self.inbox), '--id', 'task-missing', '--workspace',
                      str(self.root / 'missing'), '--text-file', str(self.text_file))
        self.assertEqual(missing.returncode, 2)
        self.assertIn('unavailable', missing.stdout)
        self.assertFalse((self.inbox / 'task-missing.json').exists())

    def test_list_filters_subagent_and_side(self):
        items = [
            {'sessionId': 'session-main', 'origin': None},
            {'sessionId': 'session-sub', 'origin': 'subagent'},
            {'sessionId': 'session-side', 'origin': 'side'},
        ]
        self.write_index(['prompt', 'task'], items)
        result = run('list', '--dir', str(self.inbox))
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertEqual([item['sessionId'] for item in output['items']], ['session-main'])
        self.assertEqual(output['count'], 1)

    def test_task_model_and_low_are_published_only_when_host_advertises_model_selection(self):
        self.write_index(['task', 'modelSelection'])
        args = self.task_args(request_id='task-low') + [
            '--model', 'deepseek-flash', '--reasoning-effort', 'Low', '--timeout', '0.2',
        ]
        result = run(*args)
        self.assertEqual(result.returncode, 2, result.stderr)
        request = json.loads((self.inbox / 'task-low.json').read_text(encoding='utf-8'))
        self.assertEqual(request['model'], 'deepseek-flash')
        self.assertEqual(request['reasoningEffort'], 'low')
        self.assertIn('request-written', result.stdout)

        again = run(*args)
        self.assertEqual(again.returncode, 2)
        self.assertIn('existing-request-reused', again.stdout)
        self.assertEqual(json.loads((self.inbox / 'task-low.json').read_text(encoding='utf-8')), request)

    def test_task_model_selection_is_refused_when_host_lacks_capability(self):
        self.write_index(['task'])
        result = run(*self.task_args(request_id='task-low') + [
            '--reasoning-effort', 'low', '--timeout', '0.2',
        ])
        self.assertEqual(result.returncode, 2)
        self.assertIn('unsupported-host', result.stdout)
        self.assertFalse((self.inbox / 'task-low.json').exists())

    def test_task_receipt_with_matching_low_selection_is_accepted(self):
        text = self.text_file.read_text(encoding='utf-8')
        receipt = {
            'ok': True, 'accepted': True, 'kind': 'task', 'id': 'task-low',
            'sessionId': 'session-123', 'workspaceId': 'workspace-1',
            'workspacePath': str(self.workspace.resolve()), 'title': '标题',
            'textSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
            'requestedModelSelection': {'model': 'deepseek-flash', 'reasoningEffort': 'low'},
            'modelSelection': {
                'provider': 'deepseek-account', 'model': 'deepseek-flash', 'reasoningEffort': 'low',
            },
        }
        (self.inbox / 'receipts' / 'task-low.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run(*self.task_args(request_id='task-low') + [
            '--model', 'deepseek-flash', '--reasoning-effort', 'low',
        ])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('session-123', result.stdout)

    def test_existing_receipt_with_different_or_unrecorded_selection_is_rejected(self):
        text = self.text_file.read_text(encoding='utf-8')
        base = {
            'ok': True, 'accepted': True, 'kind': 'task', 'id': 'task-low',
            'sessionId': 'session-123', 'workspaceId': 'workspace-1',
            'workspacePath': str(self.workspace.resolve()), 'title': '标题',
            'textSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
            'requestedModelSelection': {'model': 'deepseek-flash', 'reasoningEffort': 'low'},
            'modelSelection': {
                'provider': 'deepseek-account', 'model': 'deepseek-flash', 'reasoningEffort': 'low',
            },
        }
        receipt_path = self.inbox / 'receipts' / 'task-low.json'
        receipt_path.write_text(json.dumps(base), encoding='utf-8')
        different = run(*self.task_args(request_id='task-low') + [
            '--model', 'deepseek-flash', '--reasoning-effort', 'high',
        ])
        self.assertEqual(different.returncode, 1)
        self.assertIn('different reasoning effort', different.stdout)

        legacy = dict(base)
        legacy.pop('requestedModelSelection')
        legacy.pop('modelSelection')
        receipt_path.write_text(json.dumps(legacy), encoding='utf-8')
        missing = run(*self.task_args(request_id='task-low') + [
            '--model', 'deepseek-flash', '--reasoning-effort', 'low',
        ])
        self.assertEqual(missing.returncode, 1)
        self.assertIn('does not record model selection', missing.stdout)

    def test_failure_receipt_for_unsupported_effort_is_shown_clearly(self):
        text = self.text_file.read_text(encoding='utf-8')
        receipt = {
            'ok': False, 'accepted': False, 'kind': 'task', 'id': 'task-bad-effort',
            'sessionId': None, 'workspaceId': None, 'workspacePath': str(self.workspace.resolve()),
            'title': '标题', 'textSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
            'requestedModelSelection': {'reasoningEffort': 'minimal'},
            'reason': 'model-selection-failed', 'code': 'unsupported-reasoning-effort',
            'message': 'model does not support reasoning effort "minimal"',
        }
        (self.inbox / 'receipts' / 'task-bad-effort.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run(*self.task_args(request_id='task-bad-effort') + ['--reasoning-effort', 'minimal'])
        self.assertEqual(result.returncode, 1)
        self.assertIn('unsupported-reasoning-effort', result.stdout)
        self.assertIn('model-selection-failed', result.stdout)

    def test_send_model_and_low_are_published_and_need_capability(self):
        items = [{'sessionId': 'session-main', 'cwd': str(self.workspace), 'origin': None}]
        self.write_index(['prompt', 'modelSelection'], items)
        args = [
            'send', '--dir', str(self.inbox), '--id', 'send-low', '--session', 'session-main',
            '--text-file', str(self.text_file), '--model', 'deepseek-flash',
            '--reasoning-effort', 'low', '--timeout', '0.2',
        ]
        result = run(*args)
        self.assertEqual(result.returncode, 2, result.stderr)
        request = json.loads((self.inbox / 'send-low.json').read_text(encoding='utf-8'))
        self.assertEqual(request['sessionId'], 'session-main')
        self.assertEqual(request['model'], 'deepseek-flash')
        self.assertEqual(request['reasoningEffort'], 'low')

        self.write_index(['prompt'], items)
        result = run('send', '--dir', str(self.inbox), '--id', 'send-unsupported', '--session',
                     'session-main', '--text-file', str(self.text_file), '--reasoning-effort', 'low')
        self.assertEqual(result.returncode, 2)
        self.assertIn('unsupported-host', result.stdout)
        self.assertFalse((self.inbox / 'send-unsupported.json').exists())

    def test_send_receipt_reports_effective_selection_and_rejects_mismatch(self):
        items = [{'sessionId': 'session-main', 'cwd': str(self.workspace), 'origin': None}]
        self.write_index(['prompt', 'modelSelection'], items)
        text = self.text_file.read_text(encoding='utf-8')
        receipt = {
            'ok': True, 'accepted': True, 'id': 'send-low', 'sessionId': 'session-main',
            'requestedModelSelection': {'reasoningEffort': 'low'},
            'modelSelection': {
                'provider': 'deepseek-account', 'model': 'deepseek-flash', 'reasoningEffort': 'low',
            },
        }
        (self.inbox / 'receipts' / 'send-low.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run('send', '--dir', str(self.inbox), '--id', 'send-low', '--session',
                     'session-main', '--text-file', str(self.text_file), '--reasoning-effort', 'low')
        self.assertEqual(result.returncode, 0, result.stderr)

        wrong_effective = dict(receipt)
        wrong_effective['modelSelection'] = {
            'provider': 'deepseek-account', 'model': 'deepseek-flash', 'reasoningEffort': 'high',
        }
        (self.inbox / 'receipts' / 'send-low.json').write_text(
            json.dumps(wrong_effective), encoding='utf-8')
        mismatch = run('send', '--dir', str(self.inbox), '--id', 'send-low', '--session',
                       'session-main', '--text-file', str(self.text_file), '--reasoning-effort', 'low')
        self.assertEqual(mismatch.returncode, 1)
        self.assertIn('effective reasoning effort', mismatch.stdout)

    def test_blank_model_or_effort_is_a_usage_error(self):
        for flag in ('--model', '--reasoning-effort'):
            result = run(*self.task_args() + [flag, '   '])
            self.assertEqual(result.returncode, 2, result.stderr)

    def test_status_and_send_find_archived_receipts(self):
        archive = self.inbox / 'archive' / '2026-12'
        archive.mkdir(parents=True)
        receipt = {
            'ok': True, 'accepted': True, 'id': 'archived-1',
            'sessionId': 'session-main', 'mode': 'queue',
        }
        (archive / 'archived-1.json').write_text(json.dumps(receipt), encoding='utf-8')
        self.write_index(['prompt', 'task'], [
            {'sessionId': 'session-main', 'cwd': str(self.workspace), 'origin': None},
        ])
        status = run('status', '--dir', str(self.inbox), '--id', 'archived-1', '--timeout', '0.2')
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn('session-main', status.stdout)
        self.assertNotIn('awaiting-receipt', status.stdout)

        send = run('send', '--dir', str(self.inbox), '--id', 'archived-1', '--session',
                   'session-main', '--text-file', str(self.text_file), '--timeout', '0.2')
        self.assertEqual(send.returncode, 0, send.stderr)
        self.assertIn('session-main', send.stdout)
        self.assertFalse((self.inbox / 'archived-1.json').exists())

    def test_task_finds_archived_receipt_without_republishing(self):
        archive = self.inbox / 'archive' / '2026-12'
        archive.mkdir(parents=True)
        text = self.text_file.read_text(encoding='utf-8')
        receipt = {
            'ok': True, 'accepted': True, 'kind': 'task', 'id': 'task-archived',
            'sessionId': 'session-123', 'workspaceId': 'workspace-1',
            'workspacePath': str(self.workspace.resolve()), 'title': '标题',
            'textSha256': hashlib.sha256(text.encode('utf-8')).hexdigest(),
            'requestedModelSelection': {'reasoningEffort': 'low'},
            'modelSelection': {
                'provider': 'deepseek-account', 'model': 'deepseek-flash', 'reasoningEffort': 'low',
            },
        }
        (archive / 'task-archived.json').write_text(json.dumps(receipt), encoding='utf-8')
        result = run(*self.task_args(request_id='task-archived') + ['--reasoning-effort', 'low'])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('session-123', result.stdout)
        self.assertFalse((self.inbox / 'task-archived.json').exists())


if __name__ == '__main__':
    unittest.main(verbosity=2)
