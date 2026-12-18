// network-guard.ts — pure heuristic that blocks direct network commands in bash.
//
// This is a convenience guard, not a security boundary: the sandbox network
// policy is the boundary. It knows POSIX tools and the Windows/PowerShell
// equivalents so the same rule applies on every platform.

const BLOCKED_TOOLS =
  /\b(?:curl|wget|nc|netcat|ncat|socat|telnet|ftp|tftp|aria2c|http(?!s?:\/\/)|xh|lynx|links|w3m)\b/i;

/** PowerShell cmdlets and aliases that fetch or tunnel network data. */
const POWERSHELL_NETWORK =
  /\b(?:invoke-webrequest|invoke-restmethod|start-bitstransfer|bitsadmin|test-netconnection|test-connection|resolve-dnsname|new-object\s+(?:system\.)?net\.webclient)\b/i;

/** Short PowerShell aliases need a command boundary to avoid matching words. */
const POWERSHELL_ALIASES = /(?:^|[\s;&|(])(?:iwr|irm|tnc|nslookup)\b/i;

/** .NET web APIs usable from PowerShell one-liners. */
const DOTNET_WEB = /\b(?:webclient|httpclient|downloadstring|downloadfile|downloaddata)\b/i;

/** certutil can download files with -urlcache; bitsadmin can transfer jobs. */
const CERTUTIL_DOWNLOAD = /\bcertutil(?:\.exe)?\b[^\n]*\s-(?:urlcache|verifyctl)\b/i;

/** WSL can reach the network even when the Windows command looks innocent. */
const WSL_NETWORK = /\bwsl(?:\.exe)?\b[^\n]*\b(?:curl|wget|nc|ncat|socat|powershell|pwsh)\b/i;

const PYTHON_HTTP = /\bpython[0-9.]*\s+(?:-\S+\s+)*-m\s+(?:http\.server|SimpleHTTPServer|urllib|requests)\b/i;

// Tools that can fetch a URL directly when given one on the command line.
const NETWORK_CAPABLE =
  /\b(?:git|npm|pnpm|yarn|bun|deno|pip|pip3|uv|cargo|go|node|python[0-9.]*|ruby|perl|php|openssl|busybox|pwsh|powershell|bitsadmin|certutil)\b/i;

const RAW_URL = /\bhttps?:\/\/[^\s'"`]+/i;

/** True when a bash command string looks like direct network access. */
export function isBlockedBashCommand(command: string): boolean {
  if (BLOCKED_TOOLS.test(command)) return true;
  if (POWERSHELL_NETWORK.test(command)) return true;
  if (POWERSHELL_ALIASES.test(command)) return true;
  if (DOTNET_WEB.test(command)) return true;
  if (CERTUTIL_DOWNLOAD.test(command)) return true;
  if (WSL_NETWORK.test(command)) return true;
  if (PYTHON_HTTP.test(command)) return true;
  if (RAW_URL.test(command) && NETWORK_CAPABLE.test(command)) return true;
  return false;
}

/** Message shown when a command is blocked. */
export const BLOCKED_NETWORK_MESSAGE =
  "Blocked: use the web_search/web_fetch tools (OpenRouter server tools) instead of direct network access in bash.";
