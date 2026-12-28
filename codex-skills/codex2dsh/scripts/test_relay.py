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


if __name__ == '__main__':
    unittest.main(verbosity=2)
