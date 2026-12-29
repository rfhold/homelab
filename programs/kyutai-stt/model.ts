export const name = "kyutai-stt";
export const revision = "8d380a4d647cd8f67b22e58f50424c8bf04c182b";
export const startupSeconds = 300;
export const configPath = "/etc/kyutai-stt/config.toml";
export const configToml = `listen = "0.0.0.0:50051"
model_id = "kyutai-stt-2.6b-en"
model_dir = "/models"
device = "cuda:0"
max_audio_seconds = 60
request_timeout_seconds = 300
startup_timeout_seconds = 300
`;
export const diarizationRevision = "3533c8cf8e369892e6b79ff1bf80f7b0286a54ee";
export const diarizationConfigToml = configToml.replace("request_timeout_seconds = 300", "request_timeout_seconds = 28800") + `
[diarization]
python = "/opt/diarization/.venv/bin/python"
worker_path = "/opt/diarization/worker.py"
model_dir = "/diarization-models"
scratch_dir = "/recordings"
device = "cuda:0"
max_audio_seconds = 14400
finalization_timeout_seconds = 14400
`;
export const verifyScript = `test -f "$1/model.safetensors"
test "$(stat -c %s "$1/model.safetensors")" = 5234275128
test "$(stat -c %s "$1/tokenizer_en_audio_4000.model")" = 59339
test "$(stat -c %s "$1/mimi-pytorch-e351c8d8@125.safetensors")" = 384644900
(cd "$1" && sha256sum --check /prep/checksums.sha256)
`;
export const extraData = {
  "checksums.sha256": `2471add7da1fdb2d5dc4561e88a9069376333d992760d55d29d1db46c52849b2  model.safetensors
d461765ae179566678c93091c5fa6f2984c31bbe990bf1aa62d92c64d91bc3f6  tokenizer_en_audio_4000.model
09b782f0629851a271227fb9d36db65c041790365f11bbe5d3d59369cf863f50  mimi-pytorch-e351c8d8@125.safetensors
`,
};
export const prepareCommand = 'kyutai-stt-server prepare-model --model-dir "$stage/models"';
