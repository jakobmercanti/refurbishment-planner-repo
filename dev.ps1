[CmdletBinding()]
param(
  [ValidateSet('paths','python','test','ruff','mypy','sync')][string]$Task = 'paths',
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$ToolArguments
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'scripts/workspace-paths.ps1')
$workspace = Initialize-LocalWorkspace -ProjectRoot $PSScriptRoot
Push-Location $PSScriptRoot
try {
  switch ($Task) {
    'paths' { $workspace | ConvertTo-Json; return }
    'sync' { & uv sync --locked --extra cfd @ToolArguments }
    'python' { & uv run --locked --extra cfd python @ToolArguments }
    'test' { & uv run --locked --extra cfd python -m pytest @ToolArguments }
    'ruff' { & uv run --locked --extra cfd ruff @ToolArguments }
    'mypy' { & uv run --locked --extra cfd mypy @ToolArguments }
  }
  exit $LASTEXITCODE
} finally { Pop-Location }
