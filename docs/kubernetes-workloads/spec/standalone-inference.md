# Standalone Inference

## Purpose

This specification governs reusable vLLM and llama.cpp programs, model-specific stack configuration, GPU and host-device scheduling, persistent model caches, and secret delivery.

## Requirements

### Requirement: Configurable vLLM Program

The repository MUST provide a standalone vLLM program whose stack configuration selects the model, optional tokenizer, inference settings, runtime class, placement, resources, optional host devices, Deployment strategy, startup probe, namespace ownership, and model cache. Configurable inference settings MUST include maximum batched tokens, KV-cache data type, KV-scale calculation, and speculative decoding. The component MUST emit the corresponding vLLM argument only when that setting is configured, and omitted settings MUST preserve existing stack behavior.

The program MUST create and retain its configured Namespace by default. A stack that sets `createNamespace: false` MUST reference the existing physical Namespace with `Namespace.get` instead of creating or owning it. Standalone stacks intended to coexist in one physical Namespace MUST designate one stack to retain the default ownership behavior and use the reference path for the others.

#### Scenario: A tokenizer is configured

- Given a vLLM stack supplies a tokenizer distinct from its model source
- When the Deployment arguments are rendered
- Then `--tokenizer` contains the supplied value

#### Scenario: A tokenizer is omitted

- Given a vLLM stack does not supply a tokenizer
- When the Deployment arguments are rendered
- Then no tokenizer argument is added

#### Scenario: Optional batching and KV-cache settings are configured

- Given a vLLM stack supplies maximum batched tokens, a KV-cache data type, and KV-scale calculation
- When the Deployment arguments are rendered
- Then it includes `--max-num-batched-tokens`, `--kv-cache-dtype`, and `--calculate-kv-scales` with the configured behavior

#### Scenario: A stack shares an existing namespace

- Given another standalone stack owns the configured physical Namespace
- When the stack sets `createNamespace: false`
- Then the program references that Namespace without creating or owning another Namespace resource

### Requirement: Qwen Embedding Configuration

The `qwen3-embedding` stack MUST configure `Qwen/Qwen3-Embedding-0.6B` in BF16 with model length `32768`, GPU memory utilization `0.35`, four concurrent sequences, pooling behavior, eager execution, NVIDIA runtime, GPU-inference toleration, Athena placement, and persistent Hugging Face cache paths. It MUST preserve the deliberate scheduler behavior of omitting an `nvidia.com/gpu` resource request because Athena is shared with Gemma and planned speech services. This omission does not define or prove formal GPU partitioning; the unaccounted sharing boundary is recorded in [verification](../verification.md).

#### Scenario: Qwen resources are rendered

- Given the Qwen embedding stack is selected
- When the container resources and scheduling fields are inspected
- Then the pod targets Athena, tolerates the GPU taint, uses the NVIDIA runtime, and does not request `nvidia.com/gpu`

### Requirement: Mars Heretic Text And Image Configuration

The `qwen3.8-27b` stack MUST serve `ternary-bonsai-2.5-27b-heretic` on Mars through digest-pinned upstream CUDA llama.cpp `b13186`. It MUST select `Ternary-Bonsai-2.5-27B-Uncensored-Heretic-Q2_0.gguf` from `OS-Software/Ternary-Bonsai-2.5-27B-Uncensored-Heretic-GGUF`. It MUST support text and image inputs and retain automatic discovery of `Ternary-Bonsai-2.5-27B-mmproj-Q8_0.gguf` from the same repository. This contract does not promise video support.

The stack MUST retain its filename, resource identity, Service `qwen3-8-27b-llama-cpp`, hardware placement, and persistent model cache. It MUST reference the current `llama-cpp` Namespace without ownership. It MUST use the maximum declared context, `262144` tokens shared between input and output, without an implicit context increase. It MUST retain `q8_0` K and V caches, one parallel slot, full GPU offload, and one NVIDIA GPU. It MUST omit `nvidia.com/gpu` requests and limits while retaining the NVIDIA runtime and Mars placement. This unaccounted sharing does not provide GPU memory isolation or contention control. It MUST retain the `Recreate` Deployment strategy and approximately two-hour startup allowance.

The stack MUST enable Jinja. It MUST omit `--spec-type`, `--spec-draft-n-max`, and `--spec-draft-p-min`. The selected Heretic `Q2_0` artifact has no MTP head. Server sampling defaults MUST set temperature `0.6`, top-p `0.95`, top-k `20`, and min-p `0`. Presence penalty MUST default to `0`. Repeat penalty MUST default to `1`. Clients MUST retain request-level sampling overrides. The previous `Qwen/Qwen3.8-27B-FP8` vLLM stack MUST remain tracked at zero replicas. Agent Gateway MUST NOT select it.

### Requirement: Request-Controlled Reasoning

The Mars stack MUST retain `--reasoning on`, `--jinja`, and `--reasoning-format deepseek` for request overrides and separate `reasoning_content` output. Its server template defaults MUST set `--chat-template-kwargs '{"enable_thinking":false}'`. It MUST omit fixed `--reasoning-effort xhigh` and `--reasoning-preserve`. Its server reasoning budget MUST retain the unrestricted default `-1`.

The request contract is:

| Request controls | Intended behavior |
| --- | --- |
| No reasoning controls | Reasoning off |
| `chat_template_kwargs: {"enable_thinking": true}` | Reasoning on |
| The same enable control plus `reasoning_budget_tokens: 1024` | Reasoning on with a 1024-token reasoning budget |
| `chat_template_kwargs: {"enable_thinking": false}` | Reasoning explicitly off |
| `reasoning_effort: "none"` alone | Reasoning off, consistent with the server default |
| `enable_thinking: true` in template kwargs plus `reasoning_effort: "none"` | Reasoning remains on; historical b10630 evidence applies to the prior petruhonk model |

Clients MUST use explicit `chat_template_kwargs: {"enable_thinking": false}` to disable reasoning. The contract MUST NOT promise that `reasoning_effort: "none"` overrides explicit `enable_thinking: true`. `thinking_budget_tokens` is the fallback budget field when `reasoning_budget_tokens` is absent. A budget alone MUST NOT enable reasoning. The intended template contract uses `enable_thinking`, not `reasoning_effort` or `preserve`. HauhauCS smoke evidence covers default-off output and explicit reasoning enablement, not the full control matrix or general budget enforcement. The contract MUST NOT promise a `low`, `medium`, `high`, or `xhigh` effort-to-budget mapping. The [verification ledger](../verification.md) distinguishes observed runtime behavior from source support and unresolved checks.

#### Scenario: The Mars Heretic stack is rendered

- Given the `qwen3.8-27b` stack is selected
- When its container arguments and pod specification are inspected
- Then the stack targets Mars with one NVIDIA GPU and the declared maximum context, single slot, sampling, and Jinja settings
- And it omits `--spec-type`, `--spec-draft-n-max`, and `--spec-draft-p-min`
- And the stack selects the Heretic `Q2_0` model and automatically discovers the repository's `Q8_0` projector
- And reasoning defaults off while explicit requests can enable it or set a reasoning budget

### Requirement: Configurable llama.cpp Program

The repository MUST provide a standalone llama.cpp program whose stack configuration selects model source, client alias, server settings, runtime, placement, resources, service, probes, storage, optional host devices, and namespace ownership. It MUST create and retain its configured Namespace by default. A stack that sets `createNamespace: false` MUST reference the existing physical Namespace with `Namespace.get` instead of creating or owning it.

#### Scenario: Host devices are configured

- Given a stack declares host and container device paths
- When the llama.cpp Deployment is rendered
- Then each device becomes a hostPath volume and matching container mount

#### Scenario: Host devices are omitted

- Given a stack does not declare host devices
- When the llama.cpp Deployment is rendered
- Then it does not receive AMD device mounts by default

### Requirement: Model-Specific llama.cpp Stacks

The standalone program MUST support these independent configurations:

| Client model | Backend source and placement |
| --- | --- |
| `gemma-4-e2b` | `unsloth/gemma-4-E2B-it-GGUF` and `gemma-4-E2B-it-Q6_K.gguf` on Athena with NVIDIA runtime and GPU request |
| `ternary-bonsai-2.5-27b-heretic` | Text and image inputs with Heretic `Q2_0` and its automatic `Q8_0` projector on Mars; retained `qwen3.8-27b` stack identity, no MTP, context `262144`, `q8_0` K and V caches, one slot, and one NVIDIA GPU |
| `qwen3.6-35b-a3b` | Rollback-only `unsloth/Qwen3.6-35B-A3B-GGUF` and `Qwen3.6-35B-A3B-UD-Q6_K.gguf` resources on Mars with context `262144`, one parallel slot, NVIDIA runtime, GPU request, extended startup probe, and zero replicas |
| `gpt-oss-120b` | `ggml-org/gpt-oss-120b-GGUF` and `gpt-oss-120b-mxfp4-00001-of-00003.gguf` on Vulkan with context `131072`, one parallel slot, and the upstream ROCm server image |

#### Scenario: The ROCm stack is rendered

- Given the GPT-OSS stack is selected
- When its pod specification is inspected
- Then it mounts `/dev/kfd` and `/dev/dri`, uses privileged container access, tolerates the GPU-inference taint, and allows its extended startup probe window

#### Scenario: The Qwen3.6 rollback stack is rendered

- Given the Qwen3.6 llama.cpp stack remains available for rollback
- When its Deployment is rendered without a separate rollback authorization
- Then its desired replica count is zero

### Requirement: Persistent Hugging Face Cache

When either component receives a model-cache volume, it MUST mount that volume for model data and set `HF_HOME` and `HUGGINGFACE_HUB_CACHE` to paths on that volume unless the stack explicitly overrides them.

#### Scenario: A cache is configured without environment overrides

- Given a standalone inference stack supplies persistent model storage
- When the container environment is rendered
- Then both Hugging Face cache variables point into the mounted persistent volume

### Requirement: Hugging Face Credential Boundary

Standalone vLLM and llama.cpp stacks with Hugging Face repository or file sources MUST use the stack's immutable `hf-token` Pulumi Stash. Both programs MUST require a nonblank `HF_TOKEN` to create the Stash. They MUST reuse its original output automatically, even if the environment variable changes or disappears. They MUST treat both input and output as secrets. Only a nonblank string from the Stash output can populate the Kubernetes Secret. Validation errors MUST omit credential values.

#### Scenario: A stack reuses its token

- Given the stack has a nonblank `hf-token` Stash output
- When the standalone program starts without `HF_TOKEN`
- Then the Kubernetes Secret receives the retained Stash output without any stack opt-in

#### Scenario: A fresh stack captures a token

- Given the stack lacks an `hf-token` Stash
- When the standalone program starts with a nonblank `HF_TOKEN`
- Then the Stash captures the supplied token as a secret for Kubernetes Secret delivery

#### Scenario: A fresh stack lacks a token

- Given the stack lacks an `hf-token` Stash
- When `HF_TOKEN` is absent or blank
- Then Pulumi rejects the operation before it creates the Stash

#### Scenario: A retained token fails validation

- Given the stack has an `hf-token` Stash
- When its output is absent, blank, or a non-string value
- Then the program rejects the value before it reaches the Kubernetes Secret

### Requirement: Internal Service Exposure

Standalone inference programs MUST expose their model server through ClusterIP Services and MUST NOT create direct HTTPRoute, Ingress, or Agent Gateway resources. Client routing MUST remain separately owned by Agent Gateway.

#### Scenario: A standalone model stack is rendered

- Given a vLLM or llama.cpp stack is selected
- When edge resources are enumerated
- Then the program has an internal Service and no direct public route

## References

- [`programs/vllm/index.ts`](../../../programs/vllm/index.ts)
- [`src/components/vllm.ts`](../../../src/components/vllm.ts)
- [`programs/llama-cpp/index.ts`](../../../programs/llama-cpp/index.ts)
- [`src/components/llama-cpp.ts`](../../../src/components/llama-cpp.ts)
- [Gemma serving decision](../decisions/gemma-serving.md)
- [Heretic model card and artifacts](https://huggingface.co/OS-Software/Ternary-Bonsai-2.5-27B-Uncensored-Heretic-GGUF)
- [Historical petruhonk chat template](https://huggingface.co/petruhonk/Qwen3.8-9B-Distill-uncensored-heretic/blob/main/chat_template.jinja)
- [llama.cpp b10630 request controls (`oaicompat_chat_params_parse`)](https://github.com/ggml-org/llama.cpp/blob/b10630/tools/server/server-common.cpp)
