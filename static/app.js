/**
 * BolKhata AI — Split-Screen Counter Frontend Controller (`static/app.js`)
 *
 * Features:
 * 1. WebSocket connection to `/ws/{session_id}` for full-duplex 16kHz PCM audio + JSON telemetry
 * 2. AudioWorklet microphone capture (`static/audio-processor.js`) + gapless 24kHz PCM playback queue
 * 3. Instant barge-in buffer clearing on `interrupted` or user speech start
 * 4. Live ADK Sub-Agent routing pills (`bolkhata_root`, `khata_agent`, `inventory_agent`, `collections_agent`)
 * 5. Green "Confirmed via Voice" HITL audit pill whenever `record_khata_entry` commits
 * 6. Row highlight flash on updated customer khata rows & auto-refreshing right-panel cards
 * 7. Session Reset button + Khatabook vs. BolKhata Benchmark Stopwatch
 */

(() => {
  "use strict";

  // ==========================================================================
  // STATE
  // ==========================================================================
  let sessionId = "counter_" + Math.random().toString(36).substring(2, 9);
  let ws = null;
  let isMicActive = false;

  // Web Audio Capture (16kHz native Sinc resampler) & Playback (24kHz) State
  let captureCtx = null;
  let playbackCtx = null;
  let mediaStream = null;
  let workletNode = null;
  let sourceNode = null;
  let activePlaybackSources = [];
  let nextPlayTime = 0;
  const GEMINI_INPUT_SAMPLE_RATE = 16000;
  const GEMINI_OUTPUT_SAMPLE_RATE = 24000;

  // Dashboard snapshot for diffing customer balances & flashing rows
  let previousCustomerBalances = new Map();

  // Benchmark Stopwatch State
  let benchmarkRunning = false;
  let benchmarkStartTime = 0;
  let benchmarkElapsedMs = 0;
  let benchmarkIntervalId = null;

  // ==========================================================================
  // DOM ELEMENTS
  // ==========================================================================
  const storeNameLabel = document.getElementById("storeNameLabel");
  const storeUpiChip = document.getElementById("storeUpiChip");
  const connectionLed = document.getElementById("connectionLed");
  const latencyText = document.getElementById("latencyText");
  const bargeInText = document.getElementById("bargeInText");

  const orbWrapper = document.getElementById("orbWrapper");
  const micToggleBtn = document.getElementById("micToggleBtn");
  const orbActionText = document.getElementById("orbActionText");
  const orbStatusCaption = document.getElementById("orbStatusCaption");

  const quickPromptForm = document.getElementById("quickPromptForm");
  const quickPromptInput = document.getElementById("quickPromptInput");

  const transcriptFeed = document.getElementById("transcriptFeed");
  const transcriptEmpty = document.getElementById("transcriptEmpty");
  const languageSelect = document.getElementById("languageSelect");
  const echoSafeToggle = document.getElementById("echoSafeToggle");

  // Echo-Safe Mode: pauses outgoing mic audio while AI plays on speakers (+250ms tail)
  let echoSafeMode = true;
  let aiPlaybackEndedAt = 0;

  const resetSessionBtn = document.getElementById("resetSessionBtn");
  const benchmarkDisplay = document.getElementById("benchmarkDisplay");
  const benchmarkToggleBtn = document.getElementById("benchmarkToggleBtn");
  const benchmarkResetBtn = document.getElementById("benchmarkResetBtn");

  const lastSyncBadge = document.getElementById("lastSyncBadge");
  const manualRefreshBtn = document.getElementById("manualRefreshBtn");
  const resetDemoBtn = document.getElementById("resetDemoBtn");
  const wipeStoreBtn = document.getElementById("wipeStoreBtn");

  const kpiTotalCredit = document.getElementById("kpiTotalCredit");
  const kpiTxCount = document.getElementById("kpiTxCount");
  const kpiTotalPayments = document.getElementById("kpiTotalPayments");
  const kpiTotalOutstanding = document.getElementById("kpiTotalOutstanding");
  const kpiCustomerCount = document.getElementById("kpiCustomerCount");

  const khataCountBadge = document.getElementById("khataCountBadge");
  const khataTableBody = document.getElementById("khataTableBody");
  const floatingPoolBadge = document.getElementById("floatingPoolBadge");
  const paymentsLogBody = document.getElementById("paymentsLogBody");

  const lowStockCountBadge = document.getElementById("lowStockCountBadge");
  const lowStockList = document.getElementById("lowStockList");
  const allInventoryPills = document.getElementById("allInventoryPills");

  const recSentCount = document.getElementById("recSentCount");
  const recPaidCount = document.getElementById("recPaidCount");
  const recRecoveredAmount = document.getElementById("recRecoveredAmount");
  const recRecoveryPct = document.getElementById("recRecoveryPct");
  const remindersList = document.getElementById("remindersList");

  // Live Bill Calculator Pop-Up Elements & State
  const billPopup = document.getElementById("billPopup");
  const billPopupClose = document.getElementById("billPopupClose");
  const billPopupItems = document.getElementById("billPopupItems");
  const billPopupTotal = document.getElementById("billPopupTotal");
  const billAssignPrompt = document.getElementById("billAssignPrompt");
  const billCustomerChips = document.getElementById("billCustomerChips");
  const billCashSaleBtn = document.getElementById("billCashSaleBtn");
  let activeBillDraft = null;

  // ==========================================================================
  // FORMATTING HELPERS
  // ==========================================================================
  function formatRupees(amount) {
    const num = Number(amount || 0);
    return "₹" + num.toLocaleString("en-IN", { maximumFractionDigits: 0 });
  }

  function formatDateTime(isoStr) {
    if (!isoStr) return "—";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return "Recent";
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  }

  function formatShortTime(isoStr) {
    if (!isoStr) return "—";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return "Recent";
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
    });
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ==========================================================================
  // ORB & ADK SUB-AGENT BADGE HELPERS
  // ==========================================================================
  function setOrbState(state, captionText) {
    orbWrapper.setAttribute("data-state", state);
    if (captionText) {
      orbStatusCaption.textContent = captionText;
    }
  }

  function highlightActiveAgent(agentName) {
    if (!agentName) return;
    const pills = document.querySelectorAll(".agent-pill");
    pills.forEach((pill) => {
      if (pill.dataset.agent === agentName) {
        pill.classList.add("active");
      } else {
        pill.classList.remove("active");
      }
    });
  }

  function friendlyAgentLabel(agentName) {
    const map = {
      bolkhata_root: "Root Copilot",
      khata_agent: "Khata",
      inventory_agent: "Inventory",
      collections_agent: "Collections",
    };
    return map[agentName] || agentName || "Copilot";
  }

  // ==========================================================================
  // TRANSCRIPT & HITL AUDIT PILL RENDERING
  // ==========================================================================
  let currentPartialBubble = null;
  let currentPartialRole = null;

  function appendTranscriptMessage(role, author, text, isPartial = false) {
    const cleaned = String(text || "").replace(/\{\}/g, "").trim();
    if (!cleaned) return;
    if (transcriptEmpty) {
      transcriptEmpty.style.display = "none";
    }

    if (author) {
      highlightActiveAgent(author);
    }

    if (currentPartialBubble && currentPartialRole === role) {
      const bodyEl = currentPartialBubble.querySelector(".msg-text");
      if (bodyEl) {
        if (isPartial) {
          bodyEl.textContent += text.replace(/\{\}/g, "");
        } else {
          bodyEl.textContent = cleaned;
        }
      }
      if (!isPartial) {
        currentPartialBubble = null;
        currentPartialRole = null;
      }
      transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
      return;
    }

    const bubble = document.createElement("div");
    bubble.className = `msg-bubble ${role === "user" ? "msg-user" : "msg-agent"}`;

    const badgeLabel = role === "user" ? "Shopkeeper" : friendlyAgentLabel(author);
    bubble.innerHTML = `
      <div class="msg-meta">
        <span class="msg-agent-badge">${escapeHtml(badgeLabel)}</span>
      </div>
      <div class="msg-text">${escapeHtml(cleaned)}</div>
    `;

    transcriptFeed.appendChild(bubble);
    transcriptFeed.scrollTop = transcriptFeed.scrollHeight;

    if (isPartial) {
      currentPartialBubble = bubble;
      currentPartialRole = role;
    } else {
      currentPartialBubble = null;
      currentPartialRole = null;
    }
  }

  function appendToolTrace(author, toolName, payload, isResult = false) {
    // Always light up the active ADK sub-agent pill in the top header strip
    if (toolName === "transfer_to_agent" && payload && payload.agent_name) {
      highlightActiveAgent(payload.agent_name);
      return; // Top ADK Router pill already shows active sub-agent; keep chat feed clean
    } else if (
      [
        "calculate_bill_draft",
        "get_customer_balance",
        "record_khata_entry",
        "log_unassigned_payment",
        "assign_floating_payment",
        "adjust_customer_balance",
        "get_daily_summary",
      ].includes(toolName)
    ) {
      highlightActiveAgent("khata_agent");
    } else if (["update_stock", "get_low_stock_items", "get_all_inventory"].includes(toolName)) {
      highlightActiveAgent("inventory_agent");
    } else if (
      ["list_overdue_customers", "send_payment_reminder", "mark_reminder_paid"].includes(toolName)
    ) {
      highlightActiveAgent("collections_agent");
    } else if (author) {
      highlightActiveAgent(author);
    }

    // Pop up the Live Voice Bill Calculator whenever calculate_bill_draft finishes
    if (isResult && toolName === "calculate_bill_draft" && payload && payload.status === "draft_ready") {
      showBillPopup(payload);
    }

    // Auto-close bill popup if the shopkeeper confirmed assignment by voice
    if (isResult && toolName === "record_khata_entry" && payload && payload.status === "recorded") {
      if (activeBillDraft) {
        hideBillPopup();
      }
    }

    // Only display compact audit pills in the transcript for state-changing mutations (not noisy read-only calls)
    const MUTATION_TOOLS = new Set([
      "record_khata_entry",
      "log_unassigned_payment",
      "assign_floating_payment",
      "adjust_customer_balance",
      "update_stock",
      "send_payment_reminder",
      "mark_reminder_paid",
    ]);
    if (!isResult || !MUTATION_TOOLS.has(toolName)) {
      return;
    }

    if (transcriptEmpty) {
      transcriptEmpty.style.display = "none";
    }

    const traceEl = document.createElement("div");
    traceEl.className = "tool-trace-item";

    const isConfirmedLedgerCommit =
      toolName === "record_khata_entry" && payload && payload.status === "recorded";

    const confirmedPillHtml = isConfirmedLedgerCommit
      ? `<span class="confirmed-voice-pill">✓ Confirmed via Voice</span>`
      : "";

    const summaryText = (payload && payload.message) || `${toolName} completed`;

    traceEl.innerHTML = `
      <span><strong>[${escapeHtml(friendlyAgentLabel(author))}]</strong> ${escapeHtml(summaryText)}</span>
      ${confirmedPillHtml}
    `;

    transcriptFeed.appendChild(traceEl);
    transcriptFeed.scrollTop = transcriptFeed.scrollHeight;
  }

  // ==========================================================================
  // RIGHT PANEL: LIVE DASHBOARD FETCH & RENDER
  // ==========================================================================
  async function fetchDashboard(highlightCustomerName = null) {
    try {
      const resp = await fetch("/api/dashboard");
      if (!resp.ok) return;
      const data = await resp.json();
      renderDashboard(data, highlightCustomerName);
      lastSyncBadge.textContent =
        "Synced " + new Date().toLocaleTimeString("en-IN", { hour12: false });
    } catch (err) {
      console.warn("Dashboard refresh failed:", err);
    }
  }

  function renderDashboard(data, highlightCustomerName = null) {
    if (data.store_name) {
      storeNameLabel.textContent = data.store_name;
    }
    if (data.store_upi_id) {
      storeUpiChip.textContent = `UPI: ${data.store_upi_id}`;
    }

    // 1. Daily Summary KPIs
    const summary = data.daily_summary || {};
    kpiTotalCredit.textContent = formatRupees(summary.total_credit_given);
    kpiTxCount.textContent = `${summary.transaction_count || 0} recorded transactions`;
    kpiTotalPayments.textContent = formatRupees(summary.total_payments_collected);
    kpiTotalOutstanding.textContent = formatRupees(summary.total_outstanding_dues);
    kpiCustomerCount.textContent = `Across ${summary.customer_count || 0} customers`;

    // 2. Live Khata Ledger Table
    const customers = data.customers || [];
    khataCountBadge.textContent = `${customers.length} Customers`;

    if (customers.length === 0) {
      khataTableBody.innerHTML = `<tr><td colspan="4" class="table-loading">No customer records found.</td></tr>`;
    } else {
      khataTableBody.innerHTML = customers
        .map((c) => {
          const bal = Number(c.balance || 0);
          const prevBal = previousCustomerBalances.get(c.id);
          const changed =
            (prevBal !== undefined && prevBal !== bal) ||
            (highlightCustomerName &&
              c.name.toLowerCase().includes(String(highlightCustomerName).toLowerCase()));

          previousCustomerBalances.set(c.id, bal);

          let badgeClass = "balance-zero";
          if (bal >= 1000) badgeClass = "balance-high";
          else if (bal > 0) badgeClass = "balance-medium";

          return `
            <tr class="${changed ? "row-updated-flash" : ""}" data-customer-id="${escapeHtml(c.id)}">
              <td>
                <div class="customer-name-cell">
                  <span>${escapeHtml(c.name)}</span>
                </div>
              </td>
              <td>${escapeHtml(c.phone || "—")}</td>
              <td>${escapeHtml(formatShortTime(c.last_tx_at))}</td>
              <td class="text-right">
                <span class="balance-badge ${badgeClass}">${formatRupees(bal)}</span>
              </td>
            </tr>
          `;
        })
        .join("");
    }

    // 3. Low Stock Alerts & Store Inventory
    const lowStock = data.low_stock_items || [];
    lowStockCountBadge.textContent = `${lowStock.length} Alert${lowStock.length === 1 ? "" : "s"}`;

    if (lowStock.length === 0) {
      lowStockList.innerHTML = `<div class="inv-chip">All kirana items are well stocked above reorder threshold.</div>`;
    } else {
      lowStockList.innerHTML = lowStock
        .map(
          (item) => `
          <div class="low-stock-item">
            <div>
              <div class="low-stock-name">${escapeHtml(item.item_name)}</div>
              <div class="low-stock-sub">Reorder threshold: ${item.reorder_level} ${escapeHtml(item.unit || "")}</div>
            </div>
            <span class="warning-pill">${item.quantity} ${escapeHtml(item.unit || "")} left</span>
          </div>
        `
        )
        .join("");
    }

    const inventory = data.inventory || [];
    allInventoryPills.innerHTML = inventory
      .map(
        (item) => `
        <span class="inv-chip">
          ${escapeHtml(item.item_name)}: <strong>${item.quantity} ${escapeHtml(item.unit || "")}</strong>
        </span>
      `
      )
      .join("");

    // 4. Dated Payments Received Log & Floating Cash-In Pool
    const floatPool = data.floating_pool || { total_amount: 0, count: 0 };
    if (floatingPoolBadge) {
      floatingPoolBadge.textContent =
        floatPool.total_amount > 0
          ? `Floating Pool: ${formatRupees(floatPool.total_amount)} (${floatPool.count} unassigned)`
          : "Floating Pool: ₹0";
      floatingPoolBadge.className =
        floatPool.total_amount > 0 ? "card-badge badge-warning" : "card-badge";
    }
    if (paymentsLogBody) {
      const payments = data.payments_received || [];
      if (payments.length === 0) {
        paymentsLogBody.innerHTML = `<tr><td colspan="5" class="table-loading">No payments received yet.</td></tr>`;
      } else {
        paymentsLogBody.innerHTML = payments
          .map((p) => {
            const isFloating = p.tx_type === "unassigned_payment" && p.status === "unassigned";
            const isAssigned = p.tx_type === "unassigned_payment" && p.status === "assigned";
            let statusHtml = `<span class="reminder-status-badge status-paid">Settled</span>`;
            if (isFloating) {
              statusHtml = `<span class="reminder-status-badge status-floating">Floating</span>`;
            } else if (isAssigned) {
              statusHtml = `<span class="reminder-status-badge status-assigned">Assigned → ${escapeHtml(p.assigned_to || "")}</span>`;
            }
            return `
              <tr>
                <td>${escapeHtml(formatDateTime(p.created_at))}</td>
                <td><strong>${escapeHtml(p.customer_name || "Customer")}</strong></td>
                <td>${escapeHtml(p.items || "Payment received")}</td>
                <td>${statusHtml}</td>
                <td class="text-right"><span class="balance-badge balance-zero">${formatRupees(p.amount)}</span></td>
              </tr>
            `;
          })
          .join("");
      }
    }

    // 5. Collections Recovery Pilot Card
    const rec = data.collections_recovery || {};
    recSentCount.textContent = rec.sent_count ?? 0;
    recPaidCount.textContent = rec.paid_count ?? 0;
    recRecoveredAmount.textContent = formatRupees(rec.recovered_amount ?? 0);
    recRecoveryPct.textContent = `${rec.recovery_pct ?? 0}%`;

    const reminders = data.reminders || [];
    if (reminders.length === 0) {
      remindersList.innerHTML = `<div class="inv-chip">No payment reminders sent yet. Ask BolKhata to send a WhatsApp reminder!</div>`;
    } else {
      remindersList.innerHTML = reminders
        .map((r) => {
          const isPaid = r.status === "paid";
          return `
            <div class="reminder-row">
              <div class="reminder-info">
                <div class="reminder-title">
                  <span>${escapeHtml(r.customer_name)} — ${formatRupees(r.amount)}</span>
                  <span class="reminder-status-badge ${isPaid ? "status-paid" : "status-sent"}">
                    ${isPaid ? "PAID" : "SENT"}
                  </span>
                </div>
                <div class="reminder-msg">${escapeHtml(r.message)}</div>
              </div>
              <div class="reminder-actions">
                ${
                  r.whatsapp_url
                    ? `<a href="${escapeHtml(r.whatsapp_url)}" target="_blank" rel="noopener noreferrer" class="btn-whatsapp">
                        Open WhatsApp ↗
                       </a>`
                    : ""
                }
                <button
                  type="button"
                  class="btn-mark-paid"
                  data-reminder-id="${escapeHtml(r.id)}"
                  ${isPaid ? "disabled" : ""}
                >
                  ${isPaid ? "✓ Settled" : "Mark as Paid"}
                </button>
              </div>
            </div>
          `;
        })
        .join("");

      remindersList.querySelectorAll(".btn-mark-paid").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const remId = btn.getAttribute("data-reminder-id");
          if (!remId) return;
          btn.disabled = true;
          btn.textContent = "Settling...";
          try {
            const res = await fetch(`/api/reminders/${encodeURIComponent(remId)}/paid`, {
              method: "POST",
            });
            if (res.ok) {
              const payload = await res.json();
              appendToolTrace("collections_agent", "mark_reminder_paid", payload, true);
              await fetchDashboard(payload.customer_name);
            }
          } catch (err) {
            console.error("Failed to mark reminder paid:", err);
            btn.disabled = false;
            btn.textContent = "Mark as Paid";
          }
        });
      });
    }
  }

  // ==========================================================================
  // PCM AUDIO PLAYBACK (24kHz) & CAPTURE (16kHz) WITH INSTANT BARGE-IN
  // ==========================================================================
  function ensurePlaybackContext() {
    if (!playbackCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      playbackCtx = new AudioContextClass({ sampleRate: GEMINI_OUTPUT_SAMPLE_RATE });
    }
    if (playbackCtx.state === "suspended") {
      playbackCtx.resume();
    }
    return playbackCtx;
  }

  function ensureCaptureContext() {
    if (!captureCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      // Dedicated 16kHz context leverages Chrome's native C++ Sinc anti-aliasing resampler
      captureCtx = new AudioContextClass({ sampleRate: GEMINI_INPUT_SAMPLE_RATE });
    }
    if (captureCtx.state === "suspended") {
      captureCtx.resume();
    }
    return captureCtx;
  }

  function clearAudioPlaybackQueue() {
    activePlaybackSources.forEach((src) => {
      try {
        src.stop(0);
        src.disconnect();
      } catch (_) {
        // Ignore already stopped sources
      }
    });
    activePlaybackSources = [];
    if (playbackCtx) {
      nextPlayTime = playbackCtx.currentTime;
    }
  }

  function playIncomingPcmBytes(arrayBuffer) {
    const ctx = ensurePlaybackContext();
    const int16 = new Int16Array(arrayBuffer);
    if (int16.length === 0) return;

    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
    }

    const audioBuffer = ctx.createBuffer(1, float32.length, GEMINI_OUTPUT_SAMPLE_RATE);
    audioBuffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    if (nextPlayTime < now) {
      nextPlayTime = now + 0.015;
    }

    source.start(nextPlayTime);
    nextPlayTime += audioBuffer.duration;
    activePlaybackSources.push(source);

    setOrbState("speaking", "BolKhata AI is speaking • Speak anytime to barge-in");

    source.onended = () => {
      activePlaybackSources = activePlaybackSources.filter((s) => s !== source);
      if (activePlaybackSources.length === 0) {
        aiPlaybackEndedAt = performance.now();
        if (isMicActive) {
          setOrbState("listening", "Listening live (16kHz PCM) • Tamil, English, or Hindi");
        } else {
          setOrbState("idle", "Tamil • Tanglish • Hindi • Hinglish • Indian English • 16kHz Gemini Live");
        }
      }
    };
  }

  // ==========================================================================
  // WEBSOCKET CONNECTION (`/ws/{session_id}`)
  // ==========================================================================
  function sendLanguagePreference(onlyIfLocked = false) {
    if (ws && ws.readyState === WebSocket.OPEN && languageSelect) {
      if (onlyIfLocked && languageSelect.value === "auto") return;
      ws.send(JSON.stringify({ type: "set_language", language: languageSelect.value }));
    }
  }

  function ensureWebSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return ws;
    }

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${protocol}//${window.location.host}/ws/${sessionId}`;
    ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      connectionLed.classList.add("online");
      bargeInText.textContent = "Barge-in: Ready";
      sendLanguagePreference(true);
    };

    ws.onmessage = async (event) => {
      // 1. Raw binary PCM audio stream from Gemini Live
      if (event.data instanceof ArrayBuffer) {
        playIncomingPcmBytes(event.data);
        return;
      }

      // 2. JSON telemetry events
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }

      switch (msg.type) {
        case "latency_metric":
          latencyText.textContent = `Response: ${msg.latency_ms} ms`;
          break;

        case "interrupted":
          clearAudioPlaybackQueue();
          bargeInText.textContent = "Barge-in: Triggered ⚡";
          setOrbState("interrupted", "Barge-in detected • Playback cleared immediately");
          setTimeout(() => {
            bargeInText.textContent = "Barge-in: Ready";
            if (isMicActive) {
              setOrbState("listening", "Listening live (16kHz PCM) • Tamil, English, or Hindi");
            }
          }, 900);
          break;

        case "transcript":
          appendTranscriptMessage(
            msg.role || "agent",
            msg.author || "bolkhata_root",
            msg.text,
            Boolean(msg.partial || !msg.finished)
          );
          break;

        case "tool_call":
          appendToolTrace(msg.author, msg.name, msg.args, false);
          break;

        case "tool_result":
          appendToolTrace(msg.author, msg.name, msg.result, true);
          await fetchDashboard(msg.result && msg.result.customer_name);
          break;

        case "turn_complete":
          currentPartialBubble = null;
          currentPartialRole = null;
          break;

        case "session_reset":
          latencyText.textContent = "Response: -- ms";
          highlightActiveAgent("bolkhata_root");
          break;

        case "error":
          appendTranscriptMessage("agent", "bolkhata_root", `⚠️ ${msg.message}`, false);
          break;

        default:
          break;
      }
    };

    ws.onclose = () => {
      connectionLed.classList.remove("online", "active");
      if (isMicActive) {
        stopMicrophone();
      }
    };

    return ws;
  }

  // ==========================================================================
  // MICROPHONE AUDIOWORKLET CAPTURE (16kHz 16-BIT PCM)
  // ==========================================================================
  let workletLoaded = false;

  async function startMicrophone() {
    try {
      ensurePlaybackContext();
      const ctx = ensureCaptureContext();
      ensureWebSocket();

      if (!workletLoaded) {
        await ctx.audioWorklet.addModule("/static/audio-processor.js");
        workletLoaded = true;
      }

      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: GEMINI_INPUT_SAMPLE_RATE,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      sourceNode = ctx.createMediaStreamSource(mediaStream);
      workletNode = new AudioWorkletNode(ctx, "bolkhata-pcm-processor");

      workletNode.port.onmessage = (event) => {
        const data = event.data;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;

        // In Echo-Safe Speaker Mode, suppress mic frames while AI audio is playing (+250ms echo tail)
        const isEchoGated =
          echoSafeMode &&
          (activePlaybackSources.length > 0 || performance.now() - aiPlaybackEndedAt < 250);

        if (data.type === "pcm_chunk" && data.buffer) {
          if (!isEchoGated) {
            ws.send(data.buffer);
          }
        } else if (data.type === "vad_speech_start") {
          if (isEchoGated) return;
          // Local barge-in only on clear human voice (prevents speaker echo false triggers)
          if (activePlaybackSources.length > 0 && (data.rms || 0) > 0.045) {
            clearAudioPlaybackQueue();
            bargeInText.textContent = "Barge-in: Active ⚡";
          }
          ws.send(JSON.stringify({ type: "speech_start", timestamp_ms: Date.now() }));
        } else if (data.type === "vad_speech_end") {
          if (isEchoGated) return;
          ws.send(JSON.stringify({ type: "speech_end", timestamp_ms: Date.now() }));
        }
      };

      sourceNode.connect(workletNode);
      isMicActive = true;
      connectionLed.classList.add("active");
      orbActionText.textContent = "Listening...";
      setOrbState("listening", "Listening live (16kHz PCM) • Tamil, English, or Hindi");
    } catch (err) {
      console.error("Microphone error:", err);
      appendTranscriptMessage(
        "agent",
        "bolkhata_root",
        `Microphone access could not be started (${err.message}). You can still test using the text bar below.`,
        false
      );
    }
  }

  function stopMicrophone() {
    if (workletNode && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "speech_end", timestamp_ms: Date.now() }));
    }
    if (workletNode) {
      try {
        workletNode.disconnect();
      } catch (_) {}
      workletNode = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch (_) {}
      sourceNode = null;
    }
    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
    }
    isMicActive = false;
    connectionLed.classList.remove("active");
    orbActionText.textContent = "Tap to Speak";
    setOrbState("idle", "Tamil • Tanglish • Hindi • Hinglish • Indian English • 16kHz Gemini Live");
  }

  if (languageSelect) {
    languageSelect.addEventListener("change", () => {
      sendLanguagePreference(false);
    });
  }

  if (echoSafeToggle) {
    echoSafeToggle.addEventListener("click", () => {
      echoSafeMode = !echoSafeMode;
      echoSafeToggle.classList.toggle("active", echoSafeMode);
      echoSafeToggle.textContent = echoSafeMode ? "Speaker Safe" : "Barge-In Mic";
      bargeInText.textContent = echoSafeMode ? "Speaker-Safe Echo Guard" : "Barge-in: Ready";
    });
  }

  // ==========================================================================
  // BENCHMARK STOPWATCH (KHATABOOK VS. BOLKHATA SPEED COMPARISON)
  // ==========================================================================
  function updateBenchmarkDisplay() {
    const now = performance.now();
    const totalMs = benchmarkRunning
      ? benchmarkElapsedMs + (now - benchmarkStartTime)
      : benchmarkElapsedMs;
    const secs = (totalMs / 1000).toFixed(1);
    benchmarkDisplay.textContent = secs.padStart(4, "0") + "s";
  }

  benchmarkToggleBtn.addEventListener("click", () => {
    if (!benchmarkRunning) {
      benchmarkRunning = true;
      benchmarkStartTime = performance.now();
      benchmarkToggleBtn.textContent = "Stop";
      benchmarkToggleBtn.classList.add("running");
      benchmarkIntervalId = setInterval(updateBenchmarkDisplay, 100);
    } else {
      benchmarkElapsedMs += performance.now() - benchmarkStartTime;
      benchmarkRunning = false;
      benchmarkToggleBtn.textContent = "Start";
      benchmarkToggleBtn.classList.remove("running");
      clearInterval(benchmarkIntervalId);
      updateBenchmarkDisplay();
    }
  });

  benchmarkResetBtn.addEventListener("click", () => {
    benchmarkRunning = false;
    benchmarkElapsedMs = 0;
    clearInterval(benchmarkIntervalId);
    benchmarkToggleBtn.textContent = "Start";
    benchmarkToggleBtn.classList.remove("running");
    benchmarkDisplay.textContent = "00.0s";
  });

  // ==========================================================================
  // EVENT LISTENERS & INITIALIZATION
  // ==========================================================================
  micToggleBtn.addEventListener("click", () => {
    if (isMicActive) {
      stopMicrophone();
    } else {
      startMicrophone();
    }
  });

  quickPromptForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = quickPromptInput.value.trim();
    if (!text) return;
    quickPromptInput.value = "";

    appendTranscriptMessage("user", "user", text, false);
    const socket = ensureWebSocket();
    const sendPayload = () => {
      socket.send(JSON.stringify({ type: "text", text }));
    };

    if (socket.readyState === WebSocket.OPEN) {
      sendPayload();
    } else {
      socket.addEventListener("open", sendPayload, { once: true });
    }
  });

  resetSessionBtn.addEventListener("click", () => {
    clearAudioPlaybackQueue();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "reset_session" }));
      ws.close();
    }
    sessionId = "counter_" + Math.random().toString(36).substring(2, 9);
    transcriptFeed.innerHTML = "";
    if (transcriptEmpty) {
      transcriptEmpty.style.display = "block";
      transcriptFeed.appendChild(transcriptEmpty);
    }
    latencyText.textContent = "Response: -- ms";
    highlightActiveAgent("bolkhata_root");
    ensureWebSocket();
  });

  manualRefreshBtn.addEventListener("click", () => {
    fetchDashboard();
  });

  if (resetDemoBtn) {
    resetDemoBtn.addEventListener("click", async () => {
      resetDemoBtn.disabled = true;
      resetDemoBtn.textContent = "Restoring...";
      try {
        const res = await fetch("/api/demo/reset", { method: "POST" });
        if (res.ok) {
          previousCustomerBalances.clear();
          const data = await res.json();
          if (data.dashboard) renderDashboard(data.dashboard);
          lastSyncBadge.textContent = "Demo data restored";
        }
      } catch (err) {
        console.error("Failed to reset demo data:", err);
      } finally {
        resetDemoBtn.disabled = false;
        resetDemoBtn.textContent = "Reset Demo";
      }
    });
  }

  if (wipeStoreBtn) {
    wipeStoreBtn.addEventListener("click", async () => {
      if (!window.confirm("Clear all customers, inventory, transactions, and reminders to start completely fresh?")) {
        return;
      }
      wipeStoreBtn.disabled = true;
      wipeStoreBtn.textContent = "Clearing...";
      try {
        const res = await fetch("/api/demo/wipe", { method: "POST" });
        if (res.ok) {
          previousCustomerBalances.clear();
          const data = await res.json();
          if (data.dashboard) renderDashboard(data.dashboard);
          lastSyncBadge.textContent = "Started fresh (0 records)";
        }
      } catch (err) {
        console.error("Failed to wipe store data:", err);
      } finally {
        wipeStoreBtn.disabled = false;
        wipeStoreBtn.textContent = "Start Fresh";
      }
    });
  }

  // ==========================================================================
  // LIVE VOICE BILL CALCULATOR POP-UP CONTROLLER
  // ==========================================================================
  function hideBillPopup() {
    activeBillDraft = null;
    if (billPopup) {
      billPopup.classList.add("hidden");
    }
  }

  async function assignActiveBill(mode, customerName = "") {
    if (!activeBillDraft) return;
    try {
      const res = await fetch("/api/bill/assign", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode,
          customer_name: customerName,
          amount: activeBillDraft.grand_total,
          items_summary: activeBillDraft.items_summary,
          line_items: activeBillDraft.line_items,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        appendToolTrace(
          "khata_agent",
          "record_khata_entry",
          {
            status: "recorded",
            message: data.message,
          },
          true
        );
        if (data.dashboard) {
          renderDashboard(data.dashboard, customerName || null);
        } else {
          await fetchDashboard(customerName || null);
        }
        hideBillPopup();
      }
    } catch (err) {
      console.error("Bill assignment failed:", err);
    }
  }

  function showBillPopup(draft) {
    if (!billPopup || !billPopupItems || !billPopupTotal) return;
    activeBillDraft = draft;

    const rows = (draft.line_items || [])
      .map(
        (li) => `
        <tr>
          <td>
            <strong>${escapeHtml(li.item_name)}</strong>
            <span class="bill-stock-note">In stock: ${li.stock_available} ${escapeHtml(li.unit || "")}</span>
          </td>
          <td>${li.quantity} ${escapeHtml(li.unit || "")} × ₹${li.unit_price}</td>
          <td class="text-right"><strong>${formatRupees(li.line_total)}</strong></td>
        </tr>
      `
      )
      .join("");

    billPopupItems.innerHTML = rows;
    billPopupTotal.textContent = formatRupees(draft.grand_total);

    if (billAssignPrompt) {
      billAssignPrompt.innerHTML = draft.customer_name
        ? `Assign to <strong>${escapeHtml(draft.customer_name)}</strong> or pick another customer:`
        : `Who should I assign this bill to? <span>(Speak customer name or tap below)</span>`;
    }

    if (billCustomerChips) {
      const custNames = draft.available_customers || [];
      billCustomerChips.innerHTML = custNames
        .map(
          (name) =>
            `<button type="button" class="bill-customer-chip" data-customer="${escapeHtml(name)}">+ ${escapeHtml(name)}</button>`
        )
        .join("");

      billCustomerChips.querySelectorAll(".bill-customer-chip").forEach((btn) => {
        btn.addEventListener("click", () => {
          const name = btn.getAttribute("data-customer");
          if (name) assignActiveBill("credit", name);
        });
      });
    }

    billPopup.classList.remove("hidden");
  }

  if (billPopupClose) {
    billPopupClose.addEventListener("click", hideBillPopup);
  }
  if (billCashSaleBtn) {
    billCashSaleBtn.addEventListener("click", () => assignActiveBill("cash"));
  }

  // Initial load
  fetchDashboard();
})();
