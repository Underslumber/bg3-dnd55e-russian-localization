#!/usr/bin/env node

const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1] ?? "");
}

const fileId = Number(args.get("--file-id") || 0);
const modSlug =
  args.get("--mod-slug") ||
  "dnd-55e-all-in-one-beyond-russian-localization";
const gameSlug = args.get("--game-slug") || "baldursgate3";
const debugPort = Number(args.get("--debug-port") || 9222);
const timeoutSeconds = Number(args.get("--timeout-seconds") || 120);
const whatIf = (args.get("--what-if") || "false").toLowerCase() === "true";
const requestedPlatforms = (args.get("--platforms") || "windows,mac,xboxseriesx,ps5")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const platformLabels = new Map([
  ["windows", "Windows"],
  ["mac", "Mac"],
  ["xboxseriesx", "XBOX Series X/S"],
  ["ps5", "PlayStation 5"],
]);

const adminUrl = `https://mod.io/g/${gameSlug}/m/${modSlug}/admin/settings#files`;
const bg3PortalUrl = "https://mod.io/g/baldursgate3?portal=studio";

// TARGET_SELECTOR_START
function selectModioTarget(targets, requestedAdminUrl, requestedPortalUrl) {
  const admin = new URL(requestedAdminUrl);
  const portal = new URL(requestedPortalUrl);
  const profilePath = admin.pathname.replace(/\/admin\/settings$/, "");
  const trustedPages = targets.flatMap((candidate) => {
    if (candidate.type !== "page" || !candidate.webSocketDebuggerUrl) return [];
    try {
      const url = new URL(candidate.url);
      if (url.protocol !== "https:" || url.hostname !== "mod.io" ||
          (url.port !== "" && url.port !== "443") || url.username || url.password) return [];
      return [{ candidate, url }];
    } catch {
      return [];
    }
  });
  const byStableId = (left, right) => {
    return left.candidate.id < right.candidate.id ? -1 :
      left.candidate.id > right.candidate.id ? 1 : 0;
  };
  const choose = (matches) => {
    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0].candidate;
    const ids = matches.map(({ candidate }) => candidate.id);
    if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
      throw new Error("Multiple matching mod.io browser pages do not have unique target IDs.");
    }
    return [...matches].sort(byStableId)[0].candidate;
  };

  const adminTarget = choose(trustedPages.filter(({ url }) =>
    url.origin === admin.origin && url.pathname === admin.pathname && url.search === ""));
  if (adminTarget) return adminTarget;

  const profileTarget = choose(trustedPages.filter(({ url }) =>
    url.pathname === profilePath && url.search === ""));
  if (profileTarget) return profileTarget;

  const portalTarget = choose(trustedPages.filter(({ url }) =>
    url.origin === portal.origin && url.pathname === portal.pathname &&
    url.search === portal.search));
  if (portalTarget) return portalTarget;

  const loginTarget = choose(trustedPages.filter(({ url }) =>
    url.pathname === "/login" || url.pathname === "/signin"));
  if (loginTarget) return loginTarget;

  throw new Error("No existing trusted mod.io admin, same-mod profile, BG3 portal, or login page is available.");
}
// TARGET_SELECTOR_END

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(description, operation, interval = 750, maxSeconds = timeoutSeconds) {
  const deadline = Date.now() + maxSeconds * 1000;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await operation();
    if (lastValue) {
      return lastValue;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${description}. Last value: ${JSON.stringify(lastValue)}`);
}

const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
  signal: AbortSignal.timeout(10_000),
}).then((response) => {
  if (!response.ok) {
    throw new Error(`CDP target list returned HTTP ${response.status}.`);
  }
  return response.json();
});
const target = selectModioTarget(targets, adminUrl, bg3PortalUrl);
const CDP_REQUEST_TIMEOUT_MS = 10_000;
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  let settled = false;
  const finish = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.removeEventListener("open", onOpen);
    socket.removeEventListener("error", onError);
    socket.removeEventListener("close", onClose);
    if (error) reject(error);
    else resolve();
  };
  const onOpen = () => finish();
  const onError = () => finish(new Error("CDP WebSocket failed to open."));
  const onClose = () => finish(new Error("CDP WebSocket closed before opening."));
  const timer = setTimeout(() => {
    finish(new Error("Timed out opening CDP WebSocket."));
    try { socket.close(); } catch {}
  }, CDP_REQUEST_TIMEOUT_MS);
  socket.addEventListener("open", onOpen, { once: true });
  socket.addEventListener("error", onError, { once: true });
  socket.addEventListener("close", onClose, { once: true });
});

let nextId = 1;
const pending = new Map();

function rejectPendingRequests(message) {
  for (const [id, request] of pending) {
    clearTimeout(request.timer);
    pending.delete(id);
    request.reject(new Error(message));
  }
}

socket.addEventListener("message", (event) => {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    rejectPendingRequests("Invalid CDP response.");
    return;
  }
  if (!message.id || !pending.has(message.id)) return;
  const request = pending.get(message.id);
  pending.delete(message.id);
  clearTimeout(request.timer);
  if (message.error) request.reject(new Error("CDP request failed."));
  else request.resolve(message.result);
});
socket.addEventListener("error", () => rejectPendingRequests("CDP WebSocket error."));
socket.addEventListener("close", () => rejectPendingRequests("CDP WebSocket closed."));

function call(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      const error = new Error("CDP request timed out.");
      error.code = "cdp_timeout";
      reject(error);
    }, CDP_REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    try {
      socket.send(JSON.stringify({ id, method, params }));
    } catch {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error("CDP request could not be sent."));
    }
  });
}

async function evaluate(expression) {
  const response = await call("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.text || "Browser evaluation failed.");
  }
  return response.result.value;
}

async function readModioSessionState() {
  return evaluate(String.raw`(() => {
    const url = new URL(location.href);
    const expectedModPath = '/g/baldursgate3/m/dnd-55e-all-in-one-beyond-russian-localization';
    const expectedAdminPath = expectedModPath + '/admin/settings';
    const onModio = url.protocol === 'https:' && url.hostname === 'mod.io' &&
      (url.port === '' || url.port === '443');
    const modPath = url.pathname === expectedModPath || url.pathname.startsWith(expectedModPath + '/');
    const gamePortalRoute = url.pathname === '/g/baldursgate3';
    const loginRoute = /(?:^|\/)(?:login|signin)(?:\/|$)/i.test(url.pathname);
    const pageText = document.body?.innerText || '';
    const visible = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' &&
        Number(style.opacity) !== 0 && bounds.width > 0 && bounds.height > 0 &&
        !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    };
    const labelsOf = (element) => [element.innerText, element.textContent,
      element.getAttribute('aria-label'), element.title]
      .filter(Boolean).map((value) => String(value).replace(/\s+/g, ' ').trim()).filter(Boolean);
    return {
      ready: onModio && url.pathname === expectedAdminPath &&
          url.hash === '#files' && pageText.includes('File manager') && pageText.includes('Admin') &&
          [...document.querySelectorAll('tr a[href*="/files/"][href*="/download"]')]
            .some(link => visible(link.closest('tr'))),
      loginRequired: onModio && (loginRoute || ((modPath || gamePortalRoute) &&
        [...document.querySelectorAll('a, button, [role="button"]')].some((element) =>
          visible(element) && labelsOf(element).some((label) => /^(?:log in|sign in|войти)$/i.test(label))
        ))),
      loginRoute,
      host: onModio ? 'mod.io' : 'other'
    };
  })()`);
}

async function readLoginActionState() {
  return evaluate(String.raw`(() => {
    const url = new URL(location.href);
    const expectedModPath = '/g/baldursgate3/m/dnd-55e-all-in-one-beyond-russian-localization';
    const onModio = url.protocol === 'https:' && url.hostname === 'mod.io' &&
      (url.port === '' || url.port === '443');
    const modPath = url.pathname === expectedModPath || url.pathname.startsWith(expectedModPath + '/');
    const loginRoute = url.pathname === '/login' || url.pathname === '/signin';
    const gamePortalRoute = url.pathname === '/g/baldursgate3';
    const expectedContext = onModio && (modPath || loginRoute || gamePortalRoute);
    const genericPattern = /^(?:log in|sign in|войти)$/i;
    const ssoPattern = /^(?:log in|sign in) with larian(?: studios)?$|^link your larian studios account$/i;

    const labelsOf = (element) => [element.innerText, element.textContent,
      element.getAttribute('aria-label'), element.title]
      .filter(Boolean).map((value) => String(value).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const isVisible = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' &&
        Number(style.opacity) !== 0 && bounds.width > 0 && bounds.height > 0;
    };
    const inspect = (elements, pattern, countUnsafeTarget) => {
      const counts = {
        matchingLabels: 0,
        hiddenOrOutOfBounds: 0,
        disabled: 0,
        ariaDisabled: 0,
        unsafeSsoTarget: 0
      };
      let eligible = 0;
      const unsafeTargets = [];
      for (const element of elements) {
        if (!labelsOf(element).some((label) => pattern.test(label))) continue;
        counts.matchingLabels++;
        if (!isVisible(element)) {
          counts.hiddenOrOutOfBounds++;
          continue;
        }
        if (element.disabled) {
          counts.disabled++;
          continue;
        }
        if (element.getAttribute('aria-disabled') === 'true') {
          counts.ariaDisabled++;
          continue;
        }
        if (countUnsafeTarget) {
          const linkAction = gamePortalRoute && labelsOf(element).some((label) => /^link your larian studios account$/i.test(label));
          const href = element.getAttribute('href');
          const portalLoginButton = gamePortalRoute && url.searchParams.get('portal') === 'studio' &&
            element.tagName === 'BUTTON' && !href &&
            labelsOf(element).some((label) => /^log in with larian studios$/i.test(label));
          if ((linkAction && !href) || portalLoginButton) {
            // The BG3 portal exposes its linking and Larian login actions as buttons.
          } else {
            let target;
            try {
              if (!href && !element.href) throw new TypeError('SSO control has no target');
              target = new URL(href || element.href, url);
            } catch {
              counts.unsafeSsoTarget++;
              unsafeTargets.push({ unparseable: true, linkAction, tag: element.tagName });
              continue;
            }
            const allowedHost = linkAction
              ? target.hostname === 'mod.io' || target.hostname.endsWith('.mod.io') || target.hostname === 'larian.com' || target.hostname.endsWith('.larian.com')
              : (gamePortalRoute && (target.hostname === 'mod.io' || target.hostname.endsWith('.mod.io'))) ||
                target.hostname === 'larian.com' || target.hostname.endsWith('.larian.com');
            if (target.protocol !== 'https:' || !allowedHost || !(target.port === '' || target.port === '443')) {
              counts.unsafeSsoTarget++;
              unsafeTargets.push({ protocol: target.protocol, hostname: target.hostname, port: target.port, linkAction });
              continue;
            }
          }
        }
        eligible++;
      }
      return { eligible, counts, unsafeTargets };
    };

    const generic = expectedContext && (modPath || loginRoute || gamePortalRoute)
      ? inspect([...document.querySelectorAll('a, button, [role="button"]')], genericPattern, false)
      : { eligible: 0, counts: { matchingLabels: 0, hiddenOrOutOfBounds: 0, disabled: 0, ariaDisabled: 0, unsafeSsoTarget: 0 } };
    const sso = onModio
      ? inspect([...document.querySelectorAll('a[href], button, [role="button"]')], ssoPattern, true)
      : { eligible: 0, counts: { matchingLabels: 0, hiddenOrOutOfBounds: 0, disabled: 0, ariaDisabled: 0, unsafeSsoTarget: 0 } };

    const larianHost = url.protocol === 'https:' &&
      (url.hostname === 'larian.com' || url.hostname.endsWith('.larian.com')) &&
      (url.port === '' || url.port === '443');
    const visibleApproval = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' &&
        Number(style.opacity) !== 0 && bounds.width > 0 && bounds.height > 0 &&
        !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    };
    const challenge = larianHost && [...document.querySelectorAll(
      'input[type="password"], input[autocomplete="one-time-code"], iframe[src*="captcha"], [class*="captcha"], [id*="captcha"]'
    )].some(isVisible);
    const approvalRequired = larianHost && [...document.querySelectorAll('button, [role="button"]')]
      .some((element) => visibleApproval(element) &&
        labelsOf(element).some((label) =>
          /^(?:continue|authorize|allow|confirm|proceed|продолжить|разрешить|подтвердить)$/i.test(label)
        ));
    return {
      expectedContext,
      genericCount: generic.eligible,
      ssoCount: sso.eligible,
      genericRejections: generic.counts,
      ssoRejections: sso.counts,
      ssoTargets: sso.unsafeTargets || [],
      larianHost,
      challenge,
      approvalRequired
    };
  })()`);
}

async function clickVisibleLarianSsoAction() {
  return evaluate(String.raw`(() => {
    const url = new URL(location.href);
    const expectedModPath = '/g/baldursgate3/m/dnd-55e-all-in-one-beyond-russian-localization';
    const modPath = url.pathname === expectedModPath || url.pathname.startsWith(expectedModPath + '/');
    const loginRoute = url.pathname === '/login' || url.pathname === '/signin';
    const gamePortalRoute = url.pathname === '/g/baldursgate3';
    if (url.protocol !== 'https:' || url.hostname !== 'mod.io' ||
        !(url.port === '' || url.port === '443')) return 'wrong_context';
    const visible = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' &&
        Number(style.opacity) !== 0 && bounds.width > 0 && bounds.height > 0 &&
        !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    };
    const labelsOf = (element) => [element.innerText, element.textContent,
      element.getAttribute('aria-label'), element.title]
      .filter(Boolean).map((value) => String(value).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const matches = [...document.querySelectorAll('a[href], button, [role="button"]')].filter((element) =>
      visible(element) &&
      labelsOf(element).some((label) => /^(?:log in|sign in) with larian(?: studios)?$|^link your larian studios account$/i.test(label))
    );
    if (matches.length !== 1) return matches.length ? 'ambiguous' : 'missing';
    const linkAction = labelsOf(matches[0]).some((label) => /^link your larian studios account$/i.test(label));
    if (linkAction) {
      if (!gamePortalRoute) return 'wrong_context';
      const href = matches[0].getAttribute('href');
      if (href) {
        let target;
        try { target = new URL(href, location.href); } catch { return 'invalid_target'; }
        const allowedHost = target.hostname === 'mod.io' || target.hostname.endsWith('.mod.io') || target.hostname === 'larian.com' || target.hostname.endsWith('.larian.com');
        if (target.protocol !== 'https:' || !allowedHost || !(target.port === '' || target.port === '443')) return 'invalid_target';
      }
    } else if (gamePortalRoute && url.searchParams.get('portal') === 'studio' &&
        matches[0].tagName === 'BUTTON' && !matches[0].getAttribute('href') &&
        labelsOf(matches[0]).some((label) => /^log in with larian studios$/i.test(label))) {
      // The trusted BG3 studio portal exposes SSO as a form button, not a URL.
    } else {
      let target;
      try {
        if (!matches[0].getAttribute('href') && !matches[0].href) return 'invalid_target';
        target = new URL(matches[0].getAttribute('href') || matches[0].href, location.href);
      } catch { return 'invalid_target'; }
      const allowlistedHost =
        target.hostname === 'larian.com' || target.hostname.endsWith('.larian.com') ||
        (gamePortalRoute && (target.hostname === 'mod.io' || target.hostname.endsWith('.mod.io')));
      if (target.protocol !== 'https:' || !allowlistedHost ||
          !(target.port === '' || target.port === '443')) return 'invalid_target';
    }
    if (matches[0] instanceof HTMLAnchorElement) matches[0].target = '_self';
    matches[0].click();
    return 'clicked';
  })()`);
}

async function clickLarianApprovalAction() {
  return evaluate(String.raw`(() => {
    const url = new URL(location.href);
    if (url.protocol !== 'https:' ||
        !(url.hostname === 'larian.com' || url.hostname.endsWith('.larian.com')) ||
        !(url.port === '' || url.port === '443')) return 'wrong_context';
    const visible = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none' &&
        Number(style.opacity) !== 0 && bounds.width > 0 && bounds.height > 0 &&
        !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    };
    const labels = (element) => [element.innerText, element.textContent,
      element.getAttribute('aria-label'), element.title]
      .filter(Boolean).map((value) => String(value).replace(/\s+/g, ' ').trim());
    const pattern = /^(?:continue|authorize|allow|confirm|proceed|продолжить|разрешить|подтвердить)$/i;
    const matches = [...document.querySelectorAll('button, [role="button"]')]
      .filter((element) => visible(element) && labels(element).some((label) => pattern.test(label)));
    if (matches.length !== 1) return matches.length ? 'ambiguous' : 'missing';
    matches[0].click();
    return 'clicked';
  })()`);
}

async function openFreshFileManager() {
  // Discard any stale document before checking the protected route, including
  // when only the #files fragment would otherwise change.
  await call("Page.navigate", { url: "about:blank" });
  await waitFor("previous mod.io document to close", () =>
    evaluate("location.href === 'about:blank'").catch(() => false), 150, 10);
  await call("Page.navigate", { url: adminUrl });
}

async function recoverModioSessionWithLarian() {
  console.log('[publish-modio-web] Opening the BG3 portal, then following its Larian SSO link.');
  await call("Page.navigate", { url: bg3PortalUrl });
  let actionState = await waitFor('Larian sign-in/link action on the BG3 portal', async () => {
    const state = await readLoginActionState().catch(() => null);
    return state?.expectedContext &&
      (state.ssoCount > 0 || state.challenge || state.approvalRequired)
      ? state : null;
  }, 500, Math.min(timeoutSeconds, 60)).catch(() => null);
  if (!actionState) {
    const diagnostic = await readLoginActionState().catch(() => null);
    throw new Error('The BG3 portal did not expose a Larian sign-in/link action; no generic login was opened. State: ' + JSON.stringify(diagnostic));
  }
  if (actionState.challenge) {
    throw new Error('Larian authentication requires account input; stopping before mod.io publication.');
  }
  if (actionState.approvalRequired) {
    const approval = await clickLarianApprovalAction();
    if (approval !== 'clicked') {
      throw new Error('A unique safe approval action was unavailable on the Larian authentication page.');
    }
  }
  if (actionState.ssoCount !== 1) {
    throw new Error('The BG3 portal did not expose exactly one safe Larian SSO action. State: ' + JSON.stringify(actionState));
  }

  const ssoClick = await clickVisibleLarianSsoAction();
  if (ssoClick !== 'clicked') {
    throw new Error('A unique allowlisted Larian SSO action was not available; no generic login was opened.');
  }

  const deadline = Date.now() + timeoutSeconds * 1000;
  let lastState = null;
  let lastModioState = null;
  let challengeSince = null;
  let returnedAt = null;
  while (Date.now() < deadline) {
    await sleep(1000);
    lastState = await readLoginActionState().catch(() => null);
    if (!lastState || lastState.challenge || lastState.larianHost || lastState.ssoCount > 0) {
      returnedAt = null;
    }
    if (lastState?.challenge) {
      // Larian briefly renders a login form even for a signed-in account.
      // Only observe it. Never click or fill anything while it is visible.
      challengeSince ??= Date.now();
      if (Date.now() - challengeSince < 10000) continue;
      throw new Error('Larian authentication requires account input; stopping before mod.io publication.');
    }
    if (!lastState) continue;
    challengeSince = null;
    if (lastState?.larianHost && lastState.approvalRequired) {
      const approval = await clickLarianApprovalAction();
      if (approval !== 'clicked' && approval !== 'missing') {
        throw new Error('A unique safe Larian approval action was not available.');
      }
    }

    lastModioState = await readModioSessionState().catch(() => null);
    if (lastModioState?.ready && !lastModioState.loginRequired) {
      console.log('[publish-modio-web] mod.io session was restored through the BG3 portal Larian SSO.');
      return lastModioState;
    }
    if (lastModioState?.host !== 'mod.io' || lastModioState.loginRequired || lastState.ssoCount > 0) {
      returnedAt = null;
      continue;
    }
    // Let the OAuth callback finish before replacing its document.
    returnedAt ??= Date.now();
    if (Date.now() - returnedAt < 8000) continue;
    await openFreshFileManager();
    lastModioState = await waitFor('authenticated mod.io file manager after Larian SSO', async () => {
      const current = await readModioSessionState().catch(() => null);
      return current?.ready && !current.loginRequired ? current : null;
    }, 500, Math.min(timeoutSeconds, 45)).catch(() => null);
    if (lastModioState?.ready && !lastModioState.loginRequired) return lastModioState;
  }
  throw new Error('Timed out restoring mod.io through the BG3 portal Larian SSO. State: ' +
    JSON.stringify({ larian: lastState, modio: lastModioState }));
}

function createSessionRecoveryController(recover, navigateAndWaitForAdmin, revalidateAdminSession) {
  let recoveryUsed = false;
  return async function ensureAuthenticated(state, stage) {
    if (state?.ready && !state.loginRequired) return state;
    if (state && state.host !== 'mod.io') throw new Error('Unexpected host before mod.io recovery.');
    // Silent expiry often leaves the old profile page rendered while protected admin
    // navigation redirects to /login. Recheck the exact admin route once before
    // deciding whether the SSO action is safe.
    if (!state?.loginRequired && revalidateAdminSession) {
      state = await revalidateAdminSession();
      if (state?.ready && !state.loginRequired) return state;
    }
    if (state?.host !== 'mod.io' || !state.loginRequired) {
      throw new Error(`mod.io session was lost during ${stage}; refusing SSO outside a confirmed mod.io login state. ` +
        JSON.stringify({ host: state?.host || 'unknown', loginRequired: Boolean(state?.loginRequired) }));
    }
    if (recoveryUsed) {
      throw new Error(`mod.io session was lost again during ${stage} after the single Larian SSO recovery. ` +
        JSON.stringify({ host: state.host, loginRequired: true, loginRoute: Boolean(state.loginRoute) }));
    }
    recoveryUsed = true;
    await recover();
    const restored = await navigateAndWaitForAdmin();
    if (!restored?.ready || restored.loginRequired) {
      throw new Error(`mod.io session recovery did not restore the authenticated file manager before ${stage}. ` +
        JSON.stringify({ host: restored?.host || 'unknown', loginRequired: Boolean(restored?.loginRequired) }));
    }
    return restored;
  };
}

try {
  await openFreshFileManager();
  console.log('[publish-modio-web] Stage: preflight, navigating to exact mod admin route.');
  let sessionState = await waitFor("mod.io session state", async () => {
    const state = await readModioSessionState().catch(() => null);
    return state?.ready || state?.loginRequired ? state : null;
  }, 500, Math.min(timeoutSeconds, 12)).catch(() => null);
  const revalidateAdminSession = async () => {
    console.log('[publish-modio-web] Rechecking the protected file manager after an inconclusive page.');
    await openFreshFileManager();
    return waitFor("mod.io login or authenticated file manager after admin re-navigation", async () => {
      const state = await readModioSessionState().catch(() => null);
      return state?.ready || state?.loginRequired ? state : null;
    }, 500, Math.min(timeoutSeconds, 30)).catch(() => null);
  };
  const ensureAuthenticated = createSessionRecoveryController(
    recoverModioSessionWithLarian,
    async () => {
      await openFreshFileManager();
      return waitFor("authenticated mod.io file manager after Larian SSO recovery", async () => {
        const state = await readModioSessionState();
        return state?.ready && !state.loginRequired ? state : null;
      });
    },
    revalidateAdminSession,
  );
  if (!sessionState?.ready || sessionState.loginRequired) {
    sessionState = await ensureAuthenticated(sessionState, 'preflight');
  }
  if (!sessionState.ready || sessionState.loginRequired) {
    throw new Error('mod.io browser session preflight did not reach the authenticated file manager: ' + JSON.stringify(sessionState) + '.');
  }

  if (!fileId) {
    console.log(
      JSON.stringify({
        status: "whatif",
        authenticated: true,
        adminUrl,
        message: "Authenticated mod.io file manager is available; no file was changed.",
      }),
    );
    process.exitCode = 0;
  } else {
    console.log(`[publish-modio-web] Stage: discovering existing file ${fileId} in the authenticated file manager.`);
    let notReadyPolls = 0;
    const rowState = await waitFor(`mod.io file ${fileId}`, async () => {
      const session = await readModioSessionState().catch(() => null);
      if (session && session.host !== 'mod.io') {
        throw new Error('mod.io file row discovery left the trusted mod.io context; refusing session recovery. ' +
          JSON.stringify({ host: session.host || 'unknown', loginRequired: Boolean(session.loginRequired) }));
      }
      if (session?.loginRequired || !session?.ready) {
        await ensureAuthenticated(session, 'file row discovery');
      }
      return evaluate(`(() => {
        const anchor = [...document.querySelectorAll('a')]
          .find((item) => item.href.includes('/files/${fileId}/download'));
        const row = anchor?.closest('tr');
        if (!row) return null;
        const editButton = row.querySelector('svg[data-icon="pencil-alt"]')?.closest('button');
        const publishButton = [...row.querySelectorAll('button')]
          .find((button) => button.innerText.trim() === 'Publish');
        const headers = [...(row.closest('table')?.querySelectorAll('thead th') || [])];
        const cellFor = (name) => row.children[headers.findIndex((header) => header.innerText.trim() === name)];
        return {
          found: true,
          editAvailable: Boolean(editButton && !editButton.disabled),
          publishDisabled: Boolean(publishButton?.disabled),
          live: Boolean(cellFor('Live')?.querySelector('svg[data-icon="check"]')),
          windowsLive: Boolean(cellFor('Win')?.querySelector('svg[data-icon="check-circle"].tw-text-success')),
          version: row.children[2]?.innerText.trim() || '',
          filename: row.children[0]?.innerText.trim() || ''
        };
      })()`).catch(() => null).then(async (state) => {
        if (state?.editAvailable) {
          return state;
        }
        notReadyPolls += 1;
        if (notReadyPolls % 10 === 0) {
          console.log('[publish-modio-web] File not editable yet; checking the protected route for stale session.');
          await ensureAuthenticated(null, 'stale file list');
        }
        return null;
      });
    }, 1500);

    if (!rowState.editAvailable) {
      throw new Error(`Edit control for mod.io file ${fileId} is unavailable.`);
    }

    await evaluate(`(() => {
      const row = [...document.querySelectorAll('a')]
        .find((item) => item.href.includes('/files/${fileId}/download'))?.closest('tr');
      row?.querySelector('svg[data-icon="pencil-alt"]')?.closest('button')?.click();
      return true;
    })()`);

    const editorState = await waitFor(`edit panel for file ${fileId}`, async () =>
      evaluate(`(() => {
        const marker = [...document.querySelectorAll('div, span')]
          .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
        const editor = marker?.closest('.tw-space-y-4.tw-relative');
        if (!editor) return null;
        const container = editor.parentElement;
        const buttons = [...container.querySelectorAll('button')]
          .map((button) => ({ text: button.innerText.trim(), disabled: button.disabled }));
        const platforms = [...editor.querySelectorAll('label')]
          .map((label) => ({
            label: label.innerText.trim().split('\\n')[0],
            checked: Boolean(label.querySelector('input[type="checkbox"]')?.checked),
            disabled: Boolean(label.querySelector('input[type="checkbox"]')?.disabled)
          }))
          .filter((item) => item.label);
        return { buttons, platforms };
      })()`),
    );

    const desiredLabels = requestedPlatforms.map((platform) => {
      if (!platformLabels.has(platform)) {
        throw new Error(`Unsupported mod.io platform '${platform}'.`);
      }
      return platformLabels.get(platform);
    });

    if (whatIf) {
      console.log(
        JSON.stringify({
          status: "whatif",
          authenticated: true,
          fileId,
          filename: rowState.filename,
          version: rowState.version,
          currentPlatforms: editorState.platforms,
          requestedPlatforms: desiredLabels,
          message: "The file can be finalized through the authenticated browser; no checkbox or button was changed.",
        }),
      );
      process.exitCode = 0;
    } else if (rowState.publishDisabled && rowState.live &&
        (!requestedPlatforms.includes("windows") || rowState.windowsLive) &&
        desiredLabels.length > 0 && desiredLabels.every((label) =>
          editorState.platforms.some((platform) => platform.label === label && platform.checked))) {
      await call("Page.navigate", { url: adminUrl });
      console.log(JSON.stringify({
        status: "already_live", fileId, filename: rowState.filename,
        version: rowState.version, platforms: desiredLabels,
      }));
    } else {
      const selectionRequest = await evaluate(`(() => {
        const marker = [...document.querySelectorAll('div, span')]
          .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
        const editor = marker?.closest('.tw-space-y-4.tw-relative');
        if (!editor) return { error: 'editor_missing' };
        const requested = ${JSON.stringify(desiredLabels)};
        const found = [];
        let changed = false;
        for (const label of [...editor.querySelectorAll('label')]) {
          const name = label.innerText.trim().split('\\n')[0];
          if (!requested.includes(name)) continue;
          const input = label.querySelector('input[type="checkbox"]');
          if (!input) return { error: 'checkbox_missing', name };
          found.push(name);
          if (!input.checked) {
            if (input.disabled) return { error: 'checkbox_disabled', name };
            input.click();
            changed = true;
          }
        }
        return { changed, found };
      })()`);
      if (selectionRequest.error) {
        throw new Error(`Platform selection failed: ${JSON.stringify(selectionRequest)}.`);
      }
      const absentPlatforms = desiredLabels.filter(
        (label) => !selectionRequest.found.includes(label),
      );
      if (absentPlatforms.length > 0) {
        throw new Error(`Platform controls are missing: ${absentPlatforms.join(", ")}.`);
      }

      const selection = await waitFor("requested platform selection to settle", async () =>
        evaluate(`(() => {
          const marker = [...document.querySelectorAll('div, span')]
            .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
          const editor = marker?.closest('.tw-space-y-4.tw-relative');
          if (!editor) return null;
          const requested = ${JSON.stringify(desiredLabels)};
          const result = [...editor.querySelectorAll('label')]
            .map((label) => {
              const name = label.innerText.trim().split('\\n')[0];
              const input = label.querySelector('input[type="checkbox"]');
              return { name, checked: Boolean(input?.checked), disabled: Boolean(input?.disabled) };
            })
            .filter((item) => requested.includes(item.name));
          const complete = requested.every((name) =>
            result.some((item) => item.name === name && item.checked));
          return complete ? { result } : null;
        })()`),
        250,
      );
      selection.changed = selectionRequest.changed;

      let publishTriggered = false;
      if (selection.changed) {
        const saveAction = await waitFor("enabled Save button", async () =>
          evaluate(`(() => {
            const marker = [...document.querySelectorAll('div, span')]
              .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
            const container = marker?.closest('.tw-space-y-4.tw-relative')?.parentElement;
            const button = [...(container?.querySelectorAll('button') || [])]
              .find((item) => ['Save', 'Save & publish'].includes(item.innerText.trim()));
            if (!button || button.disabled) return false;
            const action = button.innerText.trim();
            button.click();
            return action;
          })()`),
        );

        if (saveAction === "Save & publish") {
          publishTriggered = true;
        } else {
          await sleep(1500);
          const savedState = await waitFor("saved platform selection", async () =>
            evaluate(`(() => {
              const marker = [...document.querySelectorAll('div, span')]
                .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
              if (!marker) return { closed: true };
              const editor = marker.closest('.tw-space-y-4.tw-relative');
              const container = editor?.parentElement;
              const requested = ${JSON.stringify(desiredLabels)};
              const selectedLabels = [...(editor?.querySelectorAll('label') || [])]
                .filter((label) => requested.includes(label.innerText.trim().split('\\n')[0]));
              const selected = selectedLabels.length === requested.length &&
                selectedLabels.every((label) => label.querySelector('input[type="checkbox"]')?.checked);
              const saveButton = [...(container?.querySelectorAll('button') || [])]
                .find((item) => ['Save', 'Save & publish'].includes(item.innerText.trim()));
              return selected && saveButton?.disabled ? { closed: false } : false;
            })()`),
          );

          if (!savedState.closed) {
            await evaluate(`(() => {
              const marker = [...document.querySelectorAll('div, span')]
                .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
              const container = marker?.closest('.tw-space-y-4.tw-relative')?.parentElement;
              const button = [...(container?.querySelectorAll('button') || [])]
                .find((item) => item.innerText.trim() === 'Cancel');
              button?.click();
              return true;
            })()`);
            await waitFor("file editor to close", async () =>
              evaluate(`(() => ![...document.querySelectorAll('div, span')]
                .some((item) => item.textContent.trim() === 'File ID: ${fileId}'))()`),
            );
          }
        }
      } else {
        await evaluate(`(() => {
          const marker = [...document.querySelectorAll('div, span')]
            .find((item) => item.textContent.trim() === 'File ID: ${fileId}');
          const container = marker?.closest('.tw-space-y-4.tw-relative')?.parentElement;
          const button = [...(container?.querySelectorAll('button') || [])]
            .find((item) => item.innerText.trim() === 'Cancel');
          button?.click();
          return true;
        })()`);
      }

      if (!publishTriggered) {
        await call("Page.reload", { ignoreCache: true });
        await waitFor("enabled Publish button", async () =>
          evaluate(`(() => {
            const row = [...document.querySelectorAll('a')]
              .find((item) => item.href.includes('/files/${fileId}/download'))?.closest('tr');
            const button = [...(row?.querySelectorAll('button') || [])]
              .find((item) => item.innerText.trim() === 'Publish');
            if (!button || button.disabled) return false;
            button.click();
            return true;
          })()`),
        );
      }

      await waitFor("Confirm publish dialog", async () =>
        evaluate(`(() => {
          const button = [...document.querySelectorAll('button')]
            .find((item) => item.innerText.trim() === 'Confirm publish');
          if (!button || button.disabled) return false;
          button.click();
          return true;
        })()`),
      );

      await waitFor("published file state", async () =>
        evaluate(`(() => {
          const row = [...document.querySelectorAll('a')]
            .find((item) => item.href.includes('/files/${fileId}/download'))?.closest('tr');
          const button = [...(row?.querySelectorAll('button') || [])]
            .find((item) => item.innerText.trim() === 'Publish');
          return Boolean(row && button?.disabled);
        })()`),
      );

      console.log(
        JSON.stringify({
          status: "published",
          fileId,
          filename: rowState.filename,
          version: rowState.version,
          platforms: desiredLabels,
        }),
      );
      process.exitCode = 0;
    }
  }
} finally {
  socket.close();
}

