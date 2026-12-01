import { spawnSync } from "node:child_process";

export function copyToClipboard(text) {
  const payload = String(text ?? "");
  try {
    if (process.platform === "win32") {
      const res = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t",
        ],
        { input: payload, encoding: "utf8", timeout: 4000, windowsHide: true }
      );
      return res.status === 0;
    }
    if (process.platform === "darwin") {
      const res = spawnSync("pbcopy", [], { input: payload, encoding: "utf8", timeout: 4000 });
      return res.status === 0;
    }
    const res = spawnSync("xclip", ["-selection", "clipboard"], {
      input: payload,
      encoding: "utf8",
      timeout: 4000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function readClipboard() {
  try {
    if (process.platform === "win32") {
      const res = spawnSync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $v = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ($null -ne $v) { [Console]::Out.Write($v) }",
        ],
        { encoding: "utf8", timeout: 4000, windowsHide: true }
      );
      return res.status === 0 ? res.stdout : "";
    }
    if (process.platform === "darwin") {
      const res = spawnSync("pbpaste", [], { encoding: "utf8", timeout: 4000 });
      return res.status === 0 ? res.stdout : "";
    }
    const res = spawnSync("xclip", ["-selection", "clipboard", "-o"], {
      encoding: "utf8",
      timeout: 4000,
    });
    return res.status === 0 ? res.stdout : "";
  } catch {
    return "";
  }
}
