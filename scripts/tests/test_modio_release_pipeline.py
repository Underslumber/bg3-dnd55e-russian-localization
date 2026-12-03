import json
import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
ENV_EXAMPLE = (ROOT / ".env.example").read_text(encoding="utf-8")
PUBLISH = (ROOT / "scripts/publish-modio.ps1").read_text(encoding="utf-8-sig")
PUBLISH_UI = (ROOT / "scripts/publish-modio-ui.ps1").read_text(
    encoding="utf-8-sig"
)
PUBLISH_WEB = (ROOT / "scripts/publish-modio-web.mjs").read_text(encoding="utf-8")


def test_modio_only_dispatch_does_not_repeat_other_release_channels():
    assert "modio_version_tag:" in WORKFLOW
    assert "inputs.modio_version_tag != ''" in WORKFLOW
    assert "needs.build.result == 'skipped'" in WORKFLOW
    assert "needs.upload_to_nexusmods.result == 'skipped'" in WORKFLOW
    assert (
        "MODIO_VERSION_TAG: ${{ inputs.modio_version_tag || github.ref_name }}"
        in WORKFLOW
    )
    assert (
        "if: github.event_name == 'workflow_dispatch' && "
        "inputs.modio_version_tag != ''"
    ) in WORKFLOW
    assert "ref: ${{ inputs.modio_version_tag }}" in WORKFLOW
    assert "path: release-source" in WORKFLOW
    assert "-Workspace $publishWorkspace" in WORKFLOW
    assert "MODIO_BROWSER_PATH: ${{ vars.MODIO_BROWSER_PATH }}" in WORKFLOW
    assert "MODIO_BROWSER_PATH=" in ENV_EXAMPLE


def test_modio_browser_session_is_checked_before_toolkit_upload():
    preflight = PUBLISH.index(
        "Verifying the mod.io browser session before Toolkit upload"
    )
    toolkit_upload = PUBLISH.index("Toolkit GUI publish attempt")
    assert preflight < toolkit_upload
    assert "-WhatIf" in PUBLISH[preflight:toolkit_upload]
    assert "mod.io browser session preflight passed" in PUBLISH


def test_modio_login_recovery_starts_at_larian_and_never_uses_generic_login():
    recovery = PUBLISH_WEB[
        PUBLISH_WEB.index("async function recoverModioSessionWithLarian()") :
    ]
    assert 'const bg3PortalUrl = "https://mod.io/g/baldursgate3?portal=studio"' in PUBLISH_WEB
    assert "larianLoginUrl" not in PUBLISH_WEB
    assert "Opening the BG3 portal, then following its Larian SSO link" in recovery
    assert 'await call("Page.navigate", { url: bg3PortalUrl })' in recovery
    assert "State: " in recovery
    assert "clickVisibleLarianSsoAction" in recovery
    assert "clickGenericModioLoginAction" not in PUBLISH_WEB
    assert "new URL(href || element.href, url)" in PUBLISH_WEB
    assert "ssoTargets: sso.unsafeTargets || []" in PUBLISH_WEB
    assert "(gamePortalRoute && (target.hostname === 'mod.io' || target.hostname.endsWith('.mod.io')))" in PUBLISH_WEB
    assert 'url: "https://mod.io/g"' not in PUBLISH_WEB
    assert "no generic login was opened" in recovery
    assert 'await call("Page.navigate", { url: adminUrl })' in recovery
    assert "console.log(action.href)" not in PUBLISH_WEB
    assert r"replace(/\s+/g, ' ')" in PUBLISH_WEB

    page_expressions = re.findall(
        r"evaluate\(String\.raw`([\s\S]*?)`\)",
        PUBLISH_WEB,
    )
    assert page_expressions
    for expression in page_expressions:
        subprocess.run(
            ["node", "-e", f"new Function({json.dumps(expression)});"],
            check=True,
            capture_output=True,
            text=True,
        )

def test_toolkit_transient_failures_have_bounded_recovery():
    assert "Open-ProjectSettingsByCoordinates" in PUBLISH_UI
    assert "refreshing Project Settings once before failing" in PUBLISH_UI
    assert "$guiMaxAttempts = 2" in PUBLISH
    assert "no mod.io upload handoff was reached" in PUBLISH
    assert "Toolkit did not hand off a new upload" not in PUBLISH[
        PUBLISH.index("$retryablePreUploadFailure") : PUBLISH.index(
            "if (-not $SkipModioApiFinalize)"
        )
    ]


def test_platform_selection_waits_for_react_state_to_settle():
    request = PUBLISH_WEB.index("const selectionRequest")
    settle = PUBLISH_WEB.index('waitFor("requested platform selection to settle"')
    save = PUBLISH_WEB.index('waitFor("enabled Save button"')
    assert request < settle < save
    assert "input.click()" in PUBLISH_WEB[request:settle]
    assert "input.disabled" in PUBLISH_WEB[request:settle]
    assert "Platform controls are missing" in PUBLISH_WEB[request:settle]
    assert '["xboxseriesx", "XBOX Series X/S"]' in PUBLISH_WEB


def test_project_selection_invokes_verified_button_and_fails_closed():
    select = PUBLISH_UI.split("function Select-ToolkitProjectFromBrowser {", 1)[1].split(
        "function Find-DescendantByName", 1
    )[0]
    assert '-Names @("Select")' in select
    assert "$selectButton.Current.ProcessId -eq $ProcessId" in select
    assert "$selectButton.Current.IsEnabled" in select
    assert "$selectInvoke.Invoke()" in select
    assert "$selectButton.GetClickablePoint()" in select
    assert '$hit.Current.Name -ne "Select"' in select
    assert "clicking Select anyway" not in select

    dialog = PUBLISH_UI.split('Save-DiagnosticScreenshot -Tag "02-after-select-project"', 1)[1].split(
        'Save-DiagnosticScreenshot -Tag "04-after-dismiss-level-selector"', 1
    )[0]
    assert dialog.count("Find-ToolkitWindow") == 1
    assert dialog.index("-ProjectName $ProjectName") < dialog.index("throw") < dialog.index("Dismiss-LevelSelector")
