function Get-LocalWorkspacePaths {
  param([string]$ProjectRoot, [string]$NodePath)
  $node = if ($NodePath) { $NodePath } else { (Get-Command node -ErrorAction Stop).Source }
  $json = & $node (Join-Path $ProjectRoot 'scripts/local-workspace.mjs') paths
  if ($LASTEXITCODE -ne 0) { throw 'Could not resolve the external local workspace.' }
  return ($json | ConvertFrom-Json)
}

function Initialize-LocalWorkspace {
  param([string]$ProjectRoot, [string]$NodePath)
  $workspace = Get-LocalWorkspacePaths -ProjectRoot $ProjectRoot -NodePath $NodePath
  foreach ($directory in @($workspace.logs, $workspace.temp, $workspace.artifacts, $workspace.bundles,
      (Join-Path $workspace.cache 'coverage'))) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
  }
  $env:PYTHONPYCACHEPREFIX = Join-Path $workspace.cache 'pycache'
  $env:UV_CACHE_DIR = Join-Path $workspace.cache 'uv'
  $env:RUFF_CACHE_DIR = Join-Path $workspace.cache 'ruff'
  $env:MYPY_CACHE_DIR = Join-Path $workspace.cache 'mypy'
  $env:COVERAGE_FILE = Join-Path $workspace.cache 'coverage/.coverage'
  $env:TEMP = $workspace.temp
  $env:TMP = $workspace.temp
  $env:TMPDIR = $workspace.temp
  $env:BROWSER_ARTIFACTS = $workspace.artifacts
  $env:RENOVATION_FIT_EXPORT_DIR = $workspace.export
  $env:npm_config_cache = Join-Path $workspace.cache 'npm'
  $env:npm_config_store_dir = Join-Path $workspace.cache 'pnpm'
  $env:PNPM_CONFIG_STORE_DIR = Join-Path $workspace.cache 'pnpm'
  $pytestCache = Join-Path $workspace.cache 'pytest'
  if ($env:PYTEST_ADDOPTS -notmatch 'cache_dir=') {
    $env:PYTEST_ADDOPTS = ($env:PYTEST_ADDOPTS + ' -o "cache_dir=' + $pytestCache + '"').Trim()
  }
  return $workspace
}
