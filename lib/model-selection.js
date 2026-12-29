/**
 * Per-Session model and reasoning-effort selection for the desktop host.
 *
 * DSH 0.4's `sessionController.selectModel()` also calls
 * `agentDefaultModel.saveSelection()`, which changes the profile-wide default.
 * This helper deliberately does NOT use that method. It resolves the live Agent
 * through the public Host API `sessionController.resolveAgent(sessionId)`,
 * validates the exact route and effort against the live LLM catalog, then calls
 * the Agent's own `model.select()` to append a durable `model/selection` event
 * for that Session only. No global default, other Session, or writer lock is
 * touched; a Session owned by another Host fails with its original
 * `session/writer-held` error instead.
 */

/** Keep only the provider/model/optional-effort fields we understand. */
const cleanSelection = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.provider !== 'string' || value.provider.length === 0) return null
  if (typeof value.model !== 'string' || value.model.length === 0) return null
  const selection = { provider: value.provider, model: value.model }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0) {
    selection.reasoningEffort = value.reasoningEffort
  }
  return selection
}

/** Error that carries a stable code and extra diagnostic details into a receipt. */
const failure = (code, message, details) => {
  const error = new Error(message)
  error.code = code
  error.selectionFailure = true
  if (details !== undefined) error.details = details
  return error
}

/**
 * @param options.ctx - Cordis context; services are read lazily via `get`.
 */
export const createModelSelector = ({ ctx }) => {
  const readLlm = () => ctx.get('llm')
  const readDefaults = () => ctx.get('agentDefaultModel')
  const readController = () => ctx.get('sessionController')

  /** Whether this Host exposes the public interfaces needed for per-Session selection. */
  const supported = () => {
    const llm = readLlm()
    const defaults = readDefaults()
    const controller = readController()
    return typeof controller?.resolveAgent === 'function'
      && typeof llm?.listProviders === 'function'
      && typeof llm?.listModels === 'function'
      && typeof llm?.resolveModelInfo === 'function'
      && typeof llm?.resolveCallConfig === 'function'
      && typeof defaults?.currentSelection === 'function'
  }

  const requireSupported = () => {
    if (!supported()) {
      throw failure(
        'model-selection-unsupported',
        '当前 DSH 或桥接插件不支持按会话设置模型/推理等级（需要 sessionController.resolveAgent、llm 模型目录与 agentDefaultModel）',
      )
    }
  }

  /** Read the profile default without modifying it. */
  const defaultSelection = () => {
    try {
      return cleanSelection(readDefaults()?.currentSelection?.())
    } catch {
      return null
    }
  }

  /**
   * Resolve a requested model id to an advertised provider/model route.
   * Supports `provider/model`; a bare id prefers the current provider, then
   * searches other registered providers and rejects ambiguity.
   */
  const resolveRoute = async (requestedModel, base) => {
    const llm = readLlm()
    const providers = []
    try {
      for (const provider of llm.listProviders() ?? []) {
        if (typeof provider?.id === 'string' && provider.id.length > 0) providers.push(provider.id)
      }
    } catch (error) {
      throw failure('model-catalog-unavailable', `读取 DSH provider 失败：${String(error?.message ?? error)}`)
    }
    let explicitProvider = null
    let modelId = requestedModel
    if (requestedModel.includes('/')) {
      const slash = requestedModel.indexOf('/')
      const maybeProvider = requestedModel.slice(0, slash)
      const maybeModel = requestedModel.slice(slash + 1)
      if (maybeModel.length > 0 && (providers.includes(maybeProvider) || maybeProvider === base.provider)) {
        explicitProvider = maybeProvider
        modelId = maybeModel
      }
    }
    const candidates = explicitProvider !== null
      ? [explicitProvider]
      : [...new Set([base.provider, ...providers])]
    const matches = []
    const lookupFailures = []
    for (const provider of candidates) {
      try {
        const models = await llm.listModels(provider)
        if (Array.isArray(models) && models.some((entry) => entry?.id === modelId)) {
          matches.push({ provider, model: modelId })
        }
      } catch (error) {
        lookupFailures.push(`${provider}: ${String(error?.message ?? error)}`)
      }
    }
    if (matches.length === 0) {
      throw failure('model-unavailable', `DSH 当前模型目录中没有模型 "${requestedModel}"`, {
        requestedModel,
        ...(lookupFailures.length > 0 ? { lookupFailures } : {}),
      })
    }
    if (matches.length > 1) {
      const preferred = matches.find((entry) => entry.provider === base.provider)
      if (preferred !== undefined) return preferred
      throw failure('ambiguous-model', `模型 "${requestedModel}" 在多个 provider 中存在，请使用 provider/model 形式`, {
        requestedModel,
        candidates: matches.map((entry) => `${entry.provider}/${entry.model}`),
      })
    }
    return matches[0]
  }

  /** Build a clear unsupported-effort error with the live model's offered levels. */
  const effortError = async (route, effort) => {
    let available = []
    let defaultEffort = null
    try {
      const info = await readLlm().resolveModelInfo(route.provider, route.model)
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts)) {
        available = efforts.map((entry) => entry?.id).filter((id) => typeof id === 'string')
      }
      if (typeof info?.reasoning?.defaultEffort === 'string') defaultEffort = info.reasoning.defaultEffort
    } catch { /* details are best effort */ }
    const suffix = available.length > 0 ? `；可用等级：${available.join(', ')}` : ''
    return failure(
      'unsupported-reasoning-effort',
      `模型 ${route.provider}/${route.model} 不支持推理等级 "${effort}"${suffix}`,
      {
        provider: route.provider,
        model: route.model,
        reasoningEffort: effort,
        availableReasoningEfforts: available,
        ...(defaultEffort === null ? {} : { defaultReasoningEffort: defaultEffort }),
      },
    )
  }

  /** Resolve the selected/effective selection against the live model catalog. */
  const resolvePlan = async ({ requested, base }) => {
    requireSupported()
    const llm = readLlm()
    const baseSelection = cleanSelection(base)
    if (baseSelection === null) {
      throw failure('model-selection-unavailable', '无法确定当前会话或默认的 provider/model 配置')
    }
    const requestedModel = requested.model
    const requestedEffort = requested.reasoningEffort
    let route = { provider: baseSelection.provider, model: baseSelection.model }
    if (requestedModel !== undefined) route = await resolveRoute(requestedModel, baseSelection)
    let effort = requestedEffort !== undefined ? requestedEffort : baseSelection.reasoningEffort
    const build = (value) => ({
      provider: route.provider,
      model: route.model,
      ...(value === undefined ? {} : { reasoningEffort: value }),
    })
    let resolvedConfig
    try {
      resolvedConfig = await llm.resolveCallConfig(build(effort))
    } catch (error) {
      if (error?.code === 'UNSUPPORTED_REASONING_EFFORT') {
        if (requestedEffort === undefined && effort !== undefined) {
          // A model-only change can inherit an effort the new model does not
          // offer; fall back to the new model's own default.
          try {
            resolvedConfig = await llm.resolveCallConfig(build(undefined))
            effort = undefined
          } catch (retryError) {
            if (retryError?.code === 'UNSUPPORTED_REASONING_EFFORT') {
              throw await effortError(route, effort ?? '<default>')
            }
            throw failure('model-selection-failed', `校验模型配置失败：${String(retryError?.message ?? retryError)}`, {
              provider: route.provider,
              model: route.model,
            })
          }
        } else {
          throw await effortError(route, effort ?? '<default>')
        }
      } else {
        throw failure('model-selection-failed', `校验模型配置失败：${String(error?.message ?? error)}`, {
          provider: route.provider,
          model: route.model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
          ...(typeof error?.code === 'string' ? { originalCode: error.code } : {}),
        })
      }
    }
    const effective = cleanSelection({
      provider: route.provider,
      model: route.model,
      reasoningEffort: resolvedConfig?.reasoningEffort,
    })
    const selected = build(effort)
    return {
      requested: {
        ...(requestedModel === undefined ? {} : { model: requestedModel }),
        ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
      },
      previous: baseSelection,
      selected,
      effective,
    }
  }

  /** Resolve the live Agent without creating a replacement Session or stealing a lock. */
  const resolveAgent = async (sessionId) => {
    requireSupported()
    const controller = readController()
    let resolved
    try {
      resolved = await controller.resolveAgent(sessionId)
    } catch (error) {
      throw failure(
        typeof error?.code === 'string' ? error.code : 'model-selection-failed',
        `无法解析会话 ${sessionId} 以设置模型/推理等级：${String(error?.message ?? error)}`,
        { sessionId },
      )
    }
    if (resolved?.error) {
      const error = resolved.error
      throw failure(typeof error?.code === 'string' ? error.code : 'model-selection-failed', String(error?.message ?? error), { sessionId })
    }
    const agent = resolved?.agent
    if (!agent || typeof agent.model?.current !== 'function' || typeof agent.model?.select !== 'function') {
      throw failure('model-selection-unsupported', '当前 DSH Agent 没有可用的 model.select/current 接口，无法为会话设置模型或推理等级')
    }
    return agent
  }

  const currentSelection = (agent) => {
    try {
      return cleanSelection(agent?.model?.current?.())
    } catch {
      return null
    }
  }

  /** Validate a selection for a new Session against the profile default (read-only). */
  const prepareForNew = async (requested) => {
    requireSupported()
    return resolvePlan({ requested, base: defaultSelection() })
  }

  /** Validate a selection for an existing Session against its current selection. */
  const prepareForAgent = async (agent, requested) => {
    requireSupported()
    return resolvePlan({ requested, base: currentSelection(agent) ?? defaultSelection() })
  }

  /** Apply the plan through Agent.model.select and verify the readback. */
  const apply = (agent, plan) => {
    agent.model.select(plan.selected)
    const applied = currentSelection(agent)
    const matches = applied !== null
      && applied.provider === plan.selected.provider
      && applied.model === plan.selected.model
      && (plan.selected.reasoningEffort === undefined || applied.reasoningEffort === plan.selected.reasoningEffort)
    if (!matches) {
      throw failure('model-selection-not-applied', '模型选择已提交但回读结果不一致，未继续投递任务', {
        requestedSelection: plan.selected,
        actualSelection: applied,
      })
    }
    return { ...plan, applied: true }
  }

  return { supported, defaultSelection, resolveAgent, prepareForNew, prepareForAgent, apply }
}
