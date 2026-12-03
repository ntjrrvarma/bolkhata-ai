"""Environment configuration for BolKhata AI."""

import os
from pathlib import Path
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

# Automatically resolve relative GOOGLE_APPLICATION_CREDENTIALS (e.g., gcp-key.json) to absolute path
_cred_env = os.getenv("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
if _cred_env:
    _cred_path = Path(_cred_env)
    if not _cred_path.is_absolute():
        _cred_path = (BASE_DIR / _cred_path).resolve()
    if _cred_path.exists():
        os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = str(_cred_path)
elif (BASE_DIR / "gcp-key.json").exists():
    os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = str((BASE_DIR / "gcp-key.json").resolve())


def _as_bool(value: str | None, default: bool = True) -> bool:
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


GOOGLE_CLOUD_PROJECT: str = os.getenv("GOOGLE_CLOUD_PROJECT", "bolkhata-ai-live")
GOOGLE_CLOUD_LOCATION: str = os.getenv("GOOGLE_CLOUD_LOCATION", "us-central1")
GOOGLE_GENAI_USE_VERTEXAI: bool = _as_bool(os.getenv("GOOGLE_GENAI_USE_VERTEXAI"), True)
FIRESTORE_DATABASE: str = os.getenv("FIRESTORE_DATABASE", "(default)")

GEMINI_LIVE_MODEL: str = os.getenv(
    "GEMINI_LIVE_MODEL", "gemini-live-2.5-flash-native-audio"
)

USE_MOCK_DB: bool = _as_bool(os.getenv("USE_MOCK_DB"), True)
MOCK_DB_PATH: Path = BASE_DIR / os.getenv("MOCK_DB_PATH", "data/mock_db.json")

STORE_NAME: str = os.getenv("STORE_NAME", "Sharma Kirana & General Store")
STORE_UPI_ID: str = os.getenv("STORE_UPI_ID", "sharmakirana@okaxis")

TWILIO_ACCOUNT_SID: str = os.getenv("TWILIO_ACCOUNT_SID", "").strip()
TWILIO_AUTH_TOKEN: str = os.getenv("TWILIO_AUTH_TOKEN", "").strip()
TWILIO_WHATSAPP_FROM: str = os.getenv(
    "TWILIO_WHATSAPP_FROM", "whatsapp:+14155238886"
).strip()
