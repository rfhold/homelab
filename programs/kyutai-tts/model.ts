export const name = "kyutai-tts";
export const revision = "f65439609986c392cb12df63938abcc550c3fb15-323332d33f997de8394f24a193e1a76df720e01a";
export const startupSeconds = 600;
export const configPath = "/app/config/kyutai-tts-cuda.toml";
export const configToml = `listen = "0.0.0.0:50051"
python = "/app/.venv/bin/python"
worker = "/app/python/worker.py"
model_dir = "/models"
device = "cuda:0"
default_voice = "expresso-happy"
load_timeout_seconds = 600
session_timeout_seconds = 300
max_text_bytes = 5000
max_audio_seconds = 120
max_steps = 2000
threads = 4
`;
export const verifyScript = `/app/.venv/bin/python -c 'import sys; sys.path.insert(0, "/app/python"); from artifacts import verify; verify(sys.argv[1])' "$1"
`;
export const extraData = {};
export const prepareCommand = '/app/.venv/bin/python /app/python/prepare.py --model-dir "$stage/models" --cache-dir "$stage/cache"';
