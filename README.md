# BolKhata AI — Hands-Free Code-Switched Voice Copilot for Indian Kirana Stores

> **Build with Google Gemini Hackathon** | **Problem Statement:** PS 04 — Open Innovation  
> **Team:** BolKhata Labs | **Live Demo URL:** `https://bolkhata-ai-<hash>-el.a.run.app` *(Deploy via `./deploy.sh` to `asia-south1`)*

**BolKhata AI** is a real-time, full-duplex, code-switched (Hinglish / Hindi / Indian English) Voice AI counter copilot built for India's 12M+ kirana stores and micro-retailers. Powered by **Google ADK (`google-adk`)** and the **Gemini Live API (`StreamingMode.BIDI`)** on Vertex AI, it turns spoken counter conversations into verified khata ledger entries, real-time inventory deductions, low-stock alerts, and automated WhatsApp payment recovery—with **zero typing** while hands are busy weighing groceries or handling cash.

---

## 1. The Problem & Why BolKhata AI

At a peak-hour kirana counter, shopkeepers serve 3–4 customers simultaneously with flour-dusted or oil-stained hands. Traditional digital ledger apps (like Khatabook or OkCredit) require unlocking a phone, navigating 5–6 taps, searching a customer name, and typing amounts—taking **25–40 seconds per entry**. As a result:
- **30–40% of small credit (*udhaar*) transactions are forgotten** or scribbled on loose paper slips.
- **Inventory stockouts** happen silently because counter sales aren't reconciled against stock levels.
- **Overdue payments stall** because shopkeepers lack time to manually draft polite WhatsApp payment reminders.

**BolKhata AI reduces a 35-second manual ledger & stock workflow to a 4-second spoken exchange** with mandatory Human-in-the-Loop (HITL) voice confirmation and instant barge-in support.

---

## 2. System Architecture

```mermaid
flowchart LR
    subgraph Browser["Counter Device (Vanilla JS + Web Audio API)"]
        Mic["16kHz PCM Mic\n(AudioWorklet)"]
        Speaker["24kHz Gapless Playback\n+ Instant Barge-In Flush"]
        UI["Split-Screen Counter UI\n(Transcript + Live Cards)"]
    end

    subgraph CloudRun["Google Cloud Run (asia-south1 / FastAPI)"]
        WS["/ws/{session_id}\nAsync Upstream + Downstream"]
        REST["GET /api/dashboard\nPOST /api/reminders/{id}/paid"]
        Queue["ADK LiveRequestQueue\n+ Runner.run_live(BIDI)"]
    end

    subgraph ADK["Google ADK Multi-Agent Hierarchy"]
        Root["bolkhata_root\n(Counter Copilot + HITL Guardrail)"]
        Khata["khata_agent\n(Ledger & Daily Summary)"]
        Inv["inventory_agent\n(Stock & Reorder Alerts)"]
        Coll["collections_agent\n(Overdue & WhatsApp Recovery)"]
    end

    subgraph GCP["Vertex AI & Data Layer"]
        Gemini["Gemini Live API\n(Native Audio BIDI + Context Compression)"]
        DB[("Cloud Firestore\n(or Local JSON Mock DB)")]
        WA["Twilio WhatsApp API\n/ wa.me Click-to-Chat"]
    end

    Mic -- "16kHz 16-bit PCM" --> WS
    WS -- "24kHz Audio + JSON Telemetry\n(latency_metric, tool_call, interrupted)" --> Speaker
    REST <--> UI
    WS <--> Queue
    Queue <--> Root
    Root --> Khata
    Root --> Inv
    Root --> Coll
    Root <--> Gemini
    Khata <--> DB
    Inv <--> DB
    Coll <--> DB
    Coll --> WA
```

---

## 3. Google ADK Multi-Agent Hierarchy & Mandatory HITL Guardrail

Defined in [`app/agent.py`](app/agent.py) and [`app/tools.py`](app/tools.py):

| Agent | Role & Guardrails | ADK Tools |
| :--- | :--- | :--- |
| **`bolkhata_root`** | Root Counter Copilot. Understands natural Hinglish, Hindi, and Indian English. Enforces the **Mandatory HITL Financial Guardrail** and routes to specialist sub-agents. | Sub-agent orchestration (`khata_agent`, `inventory_agent`, `collections_agent`) |
| **`khata_agent`** | Manages customer credit (*udhaar*) and payment (*jama*) records. **Never writes to the ledger without first reading back Customer Name, Items, and Exact Rupee Amount and receiving explicit verbal confirmation** (`"haan"`, `"yes"`, `"confirm"`, `"theek hai"`). | `get_customer_balance(customer_name)`<br>`record_khata_entry(customer_name, amount, items, tx_type, confirmed_by_voice=True)`<br>`get_daily_summary()` |
| **`inventory_agent`** | Tracks item stock levels on sales/restocks and triggers proactive low-stock reorder warnings. | `update_stock(item_name, delta)`<br>`get_low_stock_items()` |
| **`collections_agent`** | Identifies overdue customers, dispatches vernacular WhatsApp payment reminders with UPI IDs, and tracks recovery metrics. | `list_overdue_customers(min_amount=1000)`<br>`send_payment_reminder(customer_name, language="hinglish")`<br>`mark_reminder_paid(reminder_id)` |

---

## 4. Key Engineering Highlights

- **Full-Duplex 16kHz AudioWorklet Pipeline ([`static/audio-processor.js`](static/audio-processor.js)):** Captures raw Float32 mic audio, downsamples in-thread to 16kHz 16-bit mono PCM chunks (`100ms` frames), and detects voice activity edges (`vad_speech_start` / `vad_speech_end`).
- **Sub-Second Barge-In & Live Latency Telemetry ([`app/main.py`](app/main.py), [`static/app.js`](static/app.js)):** Measures exact `speech_end` → `first_audio_byte` turnaround in milliseconds and flushes scheduled Web Audio buffers immediately when the shopkeeper interrupts.
- **GCP Credit & Context Optimization:** Configures `RunConfig` with `StreamingMode.BIDI`, `SessionResumptionConfig(transparent=True)`, and `ContextWindowCompressionConfig(trigger_tokens=16000, sliding_window=SlidingWindow(target_tokens=8000))`, plus a one-click **Reset Session** button in the UI.
- **Dual-Mode Persistence ([`app/db.py`](app/db.py)):** Seamlessly switches between **Google Cloud Firestore (Native Mode)** in production and a thread-safe local JSON database (`USE_MOCK_DB=true`) for instant zero-credential local evaluation.

---

## 5. Project Structure

```text
bolkhata-ai/
├── app/
│   ├── __init__.py          # Exposes root_agent for `adk web`
│   ├── config.py            # Environment config (Vertex AI, Firestore, Mock DB, Twilio)
│   ├── db.py                # Unified Firestore client + USE_MOCK_DB JSON fallback
│   ├── tools.py             # All 8 ADK tools with structured returns & HITL enforcement
│   ├── agent.py             # Google ADK multi-agent hierarchy (Root + 3 Sub-Agents)
│   └── main.py              # FastAPI BIDI WebSocket bridge (/ws/{session_id}) & REST API
├── scripts/
│   ├── seed_db.py           # Seeds realistic Indian kirana customers, items, & reminders
│   ├── test_tools.py        # Smoke test & pytest suite for all 8 tools + HITL guardrail
│   └── test_phase2_api.py   # Verification suite for FastAPI REST & recovery endpoints
├── static/
│   ├── index.html           # Split-Screen Counter UI (Dark Navy Copilot + Light Cards)
│   ├── styles.css           # Responsive counter styling & row-flash animations
│   ├── audio-processor.js   # Web Audio API AudioWorklet (16kHz 16-bit PCM + VAD)
│   └── app.js               # WebSocket client, gapless PCM player, & benchmark timer
├── .env.example
├── .gitignore
├── .dockerignore
├── requirements.txt
├── Dockerfile
└── deploy.sh                # One-command Cloud Run deployment to asia-south1
```

---

## 6. Quickstart (Local Verification in 60 Seconds)

```bash
# 1. Create virtual environment & install dependencies
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# macOS / Linux:      source .venv/bin/activate
pip install -r requirements.txt

# 2. Configure environment (defaults to USE_MOCK_DB=true for instant local testing)
cp .env.example .env

# 3. Seed realistic Indian kirana data (Ramesh, Priya, Suresh, Atta, Basmati Rice, Oil, etc.)
python scripts/seed_db.py

# 4. Run automated verification suites (all 8 ADK tools + HITL guardrail + REST API)
python scripts/test_tools.py
python scripts/test_phase2_api.py

# 5. Start the BolKhata AI Counter Server
uvicorn app.main:app --reload --host 0.0.0.0 --port 8080
```

Open **`http://localhost:8080`** in Chrome (or launch **`adk web .`** to inspect the agent graph in the Google ADK Developer UI).

---

## 7. Cloud Run Deployment (`asia-south1`)

Ensure the Vertex AI API, Cloud Run API, and Cloud Firestore API are enabled in your GCP project:

```bash
export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
export GOOGLE_CLOUD_LOCATION="us-central1"
export USE_MOCK_DB="false"   # Or "true" to use pre-seeded container storage for a self-contained demo

chmod +x deploy.sh
./deploy.sh
```

`deploy.sh` builds and deploys the container to **Google Cloud Run (`asia-south1`)** with `--min-instances 0`, `--max-instances 2`, `--memory 1Gi`, `--timeout 900`, and `--session-affinity` for stable WebSocket streaming.
