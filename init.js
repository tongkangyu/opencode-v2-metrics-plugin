const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

// A step can stay "streaming" forever when a turn is interrupted without an
// end event. Treat it as idle once nothing has arrived for this long.
const STREAM_IDLE_MS = 45_000
const POLL_INTERVAL_SECONDS = 1

const formatDuration = (milliseconds) => {
  if (milliseconds === undefined || milliseconds === null || !Number.isFinite(milliseconds)) return undefined
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
  return `${(milliseconds / 1000).toFixed(2)}s`
}

const formatRate = (tokensPerSecond) => {
  if (tokensPerSecond === undefined || tokensPerSecond === null || !Number.isFinite(tokensPerSecond)) return undefined
  return `${tokensPerSecond.toFixed(tokensPerSecond >= 100 ? 0 : 1)} tok/s`
}

const formatPercent = (rate) => {
  if (rate === undefined || rate === null || !Number.isFinite(rate)) return undefined
  return `${(rate * 100).toFixed(1)}%`
}

const formatModel = (metrics) => {
  if (!metrics || !metrics.model) return "—"
  const id = `${metrics.model.providerID}/${metrics.model.modelID}`
  return metrics.model.variant ? `${id}#${metrics.model.variant}` : id
}

const isStreaming = (metric, now) => {
  if (metric.status !== "streaming" || metric.completedAt !== undefined) return false
  const lastActivity = metric.startedAt + (metric.generationMs || 0)
  return now - lastActivity < STREAM_IDLE_MS
}

// One source of truth for the word and the number, so the pill can never say
// "实时" while showing a finished turn.
const speedOf = (metric, now) => {
  if (isStreaming(metric, now)) return { label: "实时", value: metric.liveOutputTokensPerSecond }
  if (metric.averageOutputTokensPerSecond !== undefined) {
    return { label: "平均", value: metric.averageOutputTokensPerSecond }
  }
  if (metric.outputTokensPerSecond !== undefined) {
    return { label: "上次", value: metric.outputTokensPerSecond }
  }
  return { label: "速度", value: undefined }
}

// First byte is the honest network number; time to first token falls back in
// when the provider path never reports a first byte (proxy, WebSocket, retry).
const latencyOf = (metric, now) => {
  const streaming = isStreaming(metric, now)
  const network = streaming
    ? metric.networkFirstByteMs
    : (metric.averageNetworkFirstByteMs !== undefined ? metric.averageNetworkFirstByteMs : metric.networkFirstByteMs)
  if (network !== undefined) return { label: "首包", value: network }

  const firstToken = streaming
    ? metric.firstTokenMs
    : (metric.averageFirstTokenMs !== undefined ? metric.averageFirstTokenMs : metric.firstTokenMs)
  if (firstToken !== undefined) return { label: "到达", value: firstToken }

  return { label: "首包", value: undefined }
}

const cacheOf = (metric) => {
  const rate = metric.sessionCacheHitRate !== undefined ? metric.sessionCacheHitRate : metric.cacheHitRate
  return rate
}

module.exports = plugin.defineWindow((ctx) => {
  // Requires the "server-write" capability declared in plugin.toml.
  const Server = ctx.GetService("Server")
  const changed = ctx.CreateSignal()

  // sessionID -> latest MetricsValue snapshot returned by the server RPC.
  const metricsBySession = Object.create(null)
  let activeSessionID = null
  let fetching = false
  let disposed = false

  if (ctx.Disposing && typeof ctx.Disposing.Connect === "function") {
    ctx.Disposing.Connect(() => {
      disposed = true
    })
  }

  const remember = (metric) => {
    if (!metric || typeof metric.sessionID !== "string") return
    metricsBySession[metric.sessionID] = metric
  }

  async function refresh(sessionID) {
    if (!sessionID || fetching || disposed) return
    fetching = true
    try {
      const response = await Server.RpcAsync("opencode-v2-metrics", "get", { sessionID })
      if (response && response.ok && response.json) {
        // The HTTP RPC endpoint answers { output: { metrics } }; tolerate an unwrapped body too.
        const body = response.json
        const payload = body && typeof body === "object" && body.output !== undefined ? body.output : body
        const metric = payload && typeof payload === "object" && payload.metrics !== undefined ? payload.metrics : payload
        if (metric && typeof metric === "object" && typeof metric.sessionID === "string") remember(metric)
      }
    } catch (error) {
      // Keep the previous snapshot on transient failures; the next tick retries.
    } finally {
      fetching = false
    }
  }

  // Poll the local server RPC once per second for the visible composer's session.
  // This replaces both the old GUI SDK RPC client and its "updated" event stream.
  task.spawn(async () => {
    while (!disposed) {
      const sessionID = activeSessionID
      if (sessionID) {
        await refresh(sessionID)
        if (metricsBySession[sessionID]) changed.Fire()
      }
      await task.wait(POLL_INTERVAL_SECONDS)
    }
  })

  ctx.AddComposerPill({
    id: "metrics",
    order: 90,
    show: (props) => {
      // Read the signal version so the host redraws this pill when we fire it.
      changed.Version()

      const sessionID = props.sessionId
      if (sessionID && sessionID !== activeSessionID) {
        activeSessionID = sessionID
        // Fetch immediately on first render / session switch instead of waiting for the next tick.
        task.spawn(async () => {
          await refresh(sessionID)
          if (metricsBySession[sessionID]) changed.Fire()
        })
      }

      const now = Date.now()
      const metric = activeSessionID ? metricsBySession[activeSessionID] : undefined

      if (!metric) {
        return {
          label: "速度 — · 首包 — · 缓存 —",
          title: "当前会话还没有可用的指标",
          rows: [
            {
              id: "waiting",
              label: "等待模型指标",
              detail: "发送消息后显示速度、首包延迟和缓存命中率",
            },
          ],
        }
      }

      const streaming = isStreaming(metric, now)
      const speed = speedOf(metric, now)
      const latency = latencyOf(metric, now)
      const cache = cacheOf(metric)

      const speedText =
        speed.value !== undefined
          ? `${speed.label} ${formatRate(speed.value)}`
          : streaming
            ? "等待首字"
            : "速度 —"
      const latencyText = `${latency.label} ${formatDuration(latency.value) || "—"}`
      const cacheText = `缓存 ${formatPercent(cache) || "—"}`

      return {
        label: [speedText, latencyText, cacheText].join(" · "),
        title: "速度、首包与缓存指标",
        rows: [
          {
            id: "speed",
            label: `${speed.label} ${formatRate(speed.value) || "—"}`,
            detail: [
              `平均 ${formatRate(metric.averageOutputTokensPerSecond) || "—"}`,
              `上次 ${formatRate(metric.outputTokensPerSecond) || "—"}`,
              `含思考 ${formatDuration(metric.generationMs) || "—"}`,
            ].join(" · "),
          },
          {
            id: "latency",
            label: latencyText,
            detail: [
              `上次首包 ${formatDuration(metric.networkFirstByteMs) || "—"}`,
              `平均首包 ${formatDuration(metric.averageNetworkFirstByteMs) || "—"}`,
              `首字 ${formatDuration(metric.firstTokenMs) || "—"}`,
            ].join(" · "),
          },
          {
            id: "cache",
            label: cacheText,
            detail: [
              `输入 ${metric.inputTokens !== undefined ? metric.inputTokens : "—"}`,
              `缓存读 ${metric.cacheReadTokens !== undefined ? metric.cacheReadTokens : "—"}`,
              `已完成 ${metric.completedSteps !== undefined ? metric.completedSteps : 0} 步`,
            ].join(" · "),
          },
          {
            id: "model",
            label: formatModel(metric),
            detail: `状态 ${metric.status}`,
          },
        ],
      }
    },
    // OpenCode Desktop 2.6 only opens a pill popover when renderMenu is present;
    // the legacy rows array alone is no longer clickable.
    renderMenu(view, props) {
      const sessionID = props.sessionId
      return view.Memo(`metrics-menu-${sessionID}`, `${changed.Version()}`, () => {
        const metric = sessionID ? metricsBySession[sessionID] : undefined
        const row = (key, label, detail) =>
          ui.col({ key, w: "full", gap: 2 }, [
            ui.text(label, { size: 13, wrap: true, selectable: true }),
            ui.text(detail, { size: 12, wrap: true, selectable: true, color: "text-weak" }),
          ])

        if (!metric) {
          return ui.col({ key: "metrics-panel", w: "full", gap: 8, pt: 4, px: 8, pb: 8 }, [
            row("waiting", "当前会话还没有可用的指标", "发送消息后显示速度、首包延迟和缓存命中率"),
          ])
        }

        const now = Date.now()
        const streaming = isStreaming(metric, now)
        const speed = speedOf(metric, now)
        const latency = latencyOf(metric, now)
        const cache = cacheOf(metric)
        const latencyText = `${latency.label} ${formatDuration(latency.value) || "—"}`
        const cacheText = `缓存 ${formatPercent(cache) || "—"}`

        return ui.col({ key: "metrics-panel", w: "full", gap: 8, pt: 4, px: 8, pb: 8 }, [
          row(
            "speed",
            `${speed.label} ${formatRate(speed.value) || "—"}`,
            [
              `实时 ${formatRate(streaming ? metric.liveOutputTokensPerSecond : undefined) || "—"}`,
              `平均 ${formatRate(metric.averageOutputTokensPerSecond) || "—"}`,
              `上次 ${formatRate(metric.outputTokensPerSecond) || "—"}`,
              `含思考 ${formatDuration(metric.generationMs) || "—"}`,
            ].join(" · "),
          ),
          row(
            "latency",
            latencyText,
            [
              `上次首包 ${formatDuration(metric.networkFirstByteMs) || "—"}`,
              `平均首包 ${formatDuration(metric.averageNetworkFirstByteMs) || "—"}`,
              `首字 ${formatDuration(metric.firstTokenMs) || "—"}`,
            ].join(" · "),
          ),
          row(
            "cache",
            cacheText,
            [
              `命中率 ${formatPercent(metric.cacheHitRate) || "—"}`,
              `输入 ${metric.inputTokens !== undefined ? metric.inputTokens : "—"}`,
              `缓存读 ${metric.cacheReadTokens !== undefined ? metric.cacheReadTokens : "—"}`,
              `已完成 ${metric.completedSteps !== undefined ? metric.completedSteps : 0} 步`,
            ].join(" · "),
          ),
          row("model", formatModel(metric), `状态 ${metric.status}`),
        ])
      })
    },
  })
})
