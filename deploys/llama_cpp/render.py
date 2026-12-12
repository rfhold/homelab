from collections.abc import Mapping
from typing import Any

from deploys.gpu_selection import gpu_command, systemd_quote, systemd_text


REQUIRED_KEYS = (
    "unit", "container_name", "service_description", "image", "model_cache_dir",
    "alias", "cosmos_labels", "context_size", "devices",
    "gpu_layers", "split_mode", "tensor_split", "fit", "fit_target",
    "parallel_requests", "port", "gpu_vendor", "gpu_device",
)


def missing_keys(configuration: Mapping[str, Any]) -> list[str]:
    model_keys = ("hf_repo", "hf_file") if configuration.get("model_file") is None else ()
    return [key for key in (*REQUIRED_KEYS, *model_keys) if configuration.get(key) is None]


def configurations(data: Mapping[str, Any]) -> list[dict]:
    singleton = data.get("llama_cpp")
    services = ([singleton] if singleton else []) + list(
        data.get("llama_cpp_services", [])
    )
    for key in ("unit", "container_name", "port"):
        values = [service[key] for service in services if service.get(key) is not None]
        if len(set(values)) != len(values):
            raise ValueError(f"Duplicate llama.cpp {key}")
    return services


def render_context(configuration: Mapping[str, Any]) -> dict[str, str]:
    missing = missing_keys(configuration)
    if missing:
        raise ValueError(f"Incomplete llama.cpp configuration: {', '.join(missing)}")
    model_file = configuration.get("model_file")
    if model_file is not None and any(configuration.get(key) is not None for key in ("hf_repo", "hf_file")):
        raise ValueError("llama.cpp local file and Hugging Face inputs are mutually exclusive")
    arguments = [
        "/usr/bin/docker", "run", "--rm", "--name", configuration["container_name"],
        "--publish", f"{configuration['port']}:{configuration['port']}",
        "--health-cmd", f"curl --fail --silent --show-error http://127.0.0.1:{configuration['port']}/health",
        "--health-interval", "30s", "--health-timeout", "10s", "--health-retries", "5", "--health-start-period", "1h",
        "--device", "/dev/kfd", "--device", "@GPU_RENDER@",
        "--mount", f"type=bind,source={configuration['model_cache_dir']},target=/models",
        "--env", "HF_HOME=/models/huggingface", "--env", "HUGGINGFACE_HUB_CACHE=/models/huggingface/hub",
    ]
    if configuration.get("lock_model_memory"):
        arguments.extend(["--ulimit", "memlock=-1:-1"])
    arguments.append(configuration["image"])
    if model_file is None:
        arguments.extend(["--hf-repo", configuration["hf_repo"], "--hf-file", configuration["hf_file"]])
    else:
        arguments.extend(["--model", model_file])
    for flag, key in (
        ("--alias", "alias"),
        ("--port", "port"), ("--ctx-size", "context_size"), ("--device", "devices"),
        ("--n-gpu-layers", "gpu_layers"), ("--split-mode", "split_mode"),
        ("--tensor-split", "tensor_split"), ("--fit", "fit"), ("--fit-target", "fit_target"),
        ("--parallel", "parallel_requests"),
    ):
        value = configuration[key]
        arguments.extend([
            flag,
            ",".join(map(str, value)) if isinstance(value, list) else str(value),
        ])
    arguments.extend(["--models-dir", "/models", "--host", "0.0.0.0"])
    arguments.extend(configuration.get("extra_args", []))
    return {
        "description": systemd_text(configuration["service_description"]),
        "container": systemd_quote(configuration["container_name"]),
        "labels": systemd_quote(
            "COSMOS_LABELS=" + ",".join(configuration["cosmos_labels"]),
            expand_dollars=False,
        ),
        "condition_command": " ".join(
            map(systemd_quote, gpu_command(configuration, "check"))
        ),
        "start_command": " ".join(
            map(systemd_quote, gpu_command(configuration, "run") + ["--"] + arguments)
        ),
    }
