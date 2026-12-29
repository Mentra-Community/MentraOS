/**
 * @fileoverview Pages Core's sign-in server renders itself: the sign-out
 * confirmation, the page that signs a person out for a site, the signed-out
 * page and fixed-text error pages. They match the sign-in page (Red Hat
 * Display, black pill buttons, light only) and never echo request parameters.
 *
 * Each page carries its own strict Content-Security-Policy: inline styles are
 * allowed only by a per-response nonce, nothing else loads but the sign-in
 * site's own fonts, forms post only to the same origin, and no site may frame
 * it. The one script any page runs is the auto-submit script, allowed by its
 * hash on the pages that ask for it, which presses the page's
 * `#auto-submit` button; those pages also allow their form's response to
 * redirect to the one origin they name.
 */

import {createHash, randomBytes} from "node:crypto"

const LOGO = `<svg class="logo" viewBox="0 4.6 84 13.8" role="img" aria-label="Mentra" focusable="false"> <g class="logo-mark"> <rect y="12.2092" width="6.23593" height="5.67196" /> <path d="M4.93073 5.11914L16.1699 12.2091V17.881L4.93073 10.7911V5.11914Z" /> <path d="M15.0822 5.11914L26.3214 12.2091V17.881L15.0822 10.7911V5.11914Z" /> </g> <path class="logo-wordmark" d="M33.8423 17V5.83333H36.0916L39.5851 12.98L43.0787 5.83333H45.3121V17H43.7328V7.87524L39.5692 16.2024L35.4056 7.87524V17H33.8423ZM51.2835 17.1436C50.4859 17.1436 49.7627 16.9575 49.114 16.5852C48.4759 16.213 47.9654 15.7079 47.5825 15.0698C47.2103 14.4317 47.0242 13.7191 47.0242 12.9321C47.0242 12.1558 47.205 11.4539 47.5666 10.8264C47.9282 10.1883 48.4174 9.68317 49.0342 9.31095C49.651 8.92809 50.337 8.73667 51.092 8.73667C51.8471 8.73667 52.5171 8.92809 53.102 9.31095C53.687 9.68317 54.1496 10.1937 54.4899 10.8424C54.8409 11.4805 55.0163 12.2037 55.0163 13.0119V13.4586H48.6194C48.7045 13.9052 48.8693 14.304 49.114 14.655C49.3692 15.006 49.6882 15.2825 50.0711 15.4845C50.4646 15.6866 50.89 15.7876 51.3473 15.7876C51.7408 15.7876 52.1183 15.7291 52.4799 15.6121C52.8521 15.4845 53.1605 15.3037 53.4051 15.0698L54.4261 16.0748C53.9475 16.4363 53.453 16.7075 52.9425 16.8883C52.4427 17.0585 51.8897 17.1436 51.2835 17.1436ZM48.6354 12.2621H53.437C53.3732 11.8367 53.2243 11.4645 52.9904 11.1455C52.767 10.8158 52.4852 10.5606 52.1449 10.3798C51.8152 10.1883 51.4536 10.0926 51.0601 10.0926C50.656 10.0926 50.2838 10.183 49.9435 10.3638C49.6032 10.5446 49.316 10.7998 49.082 11.1295C48.8587 11.4486 48.7098 11.8261 48.6354 12.2621ZM56.5357 17V8.88024H58.1309V9.70976C58.7584 9.0504 59.5719 8.72071 60.5716 8.72071C61.1991 8.72071 61.7468 8.85365 62.2147 9.11952C62.6933 9.3854 63.0655 9.75762 63.3314 10.2362C63.6079 10.7148 63.7461 11.2678 63.7461 11.8952V17H62.1509V12.1664C62.1509 11.5283 61.9701 11.0285 61.6085 10.6669C61.2576 10.2947 60.7631 10.1086 60.125 10.1086C59.6996 10.1086 59.3167 10.199 58.9764 10.3798C58.6361 10.5606 58.3542 10.8211 58.1309 11.1614V17H56.5357ZM68.8307 17.1436C68.0437 17.1436 67.4429 16.9628 67.0281 16.6012C66.6133 16.229 66.406 15.6919 66.406 14.99V10.2202H64.6831V8.88024H66.406V6.80643L67.9852 6.42357V8.88024H70.3781V10.2202H67.9852V14.6231C67.9852 15.0379 68.0756 15.3356 68.2564 15.5164C68.4479 15.6866 68.7563 15.7717 69.1817 15.7717C69.405 15.7717 69.6018 15.7557 69.7719 15.7238C69.9527 15.6919 70.1441 15.644 70.3462 15.5802V16.9202C70.1335 16.9947 69.8836 17.0479 69.5964 17.0798C69.3199 17.1223 69.0647 17.1436 68.8307 17.1436ZM71.5533 17V8.88024H73.1486V9.91714C73.4038 9.53429 73.7175 9.23651 74.0898 9.02381C74.4726 8.80048 74.9033 8.68881 75.3819 8.68881C75.7116 8.69944 75.9828 8.7473 76.1955 8.83238V10.2681C76.0466 10.2043 75.8924 10.1617 75.7329 10.1405C75.5733 10.1086 75.4138 10.0926 75.2543 10.0926C74.7864 10.0926 74.3716 10.2202 74.01 10.4755C73.6484 10.7201 73.3613 11.0817 73.1486 11.5602V17H71.5533ZM79.7144 17.1436C79.1294 17.1436 78.6136 17.0425 78.167 16.8405C77.7203 16.6278 77.3694 16.3353 77.1141 15.9631C76.8589 15.5909 76.7313 15.1602 76.7313 14.671C76.7313 13.9052 77.0237 13.3044 77.6086 12.8683C78.1936 12.4217 78.9965 12.1983 80.0175 12.1983C80.8151 12.1983 81.5542 12.3525 82.2348 12.661V11.7995C82.2348 11.2146 82.0647 10.7786 81.7244 10.4914C81.3947 10.2043 80.9055 10.0607 80.2567 10.0607C79.8845 10.0607 79.4963 10.1192 79.0922 10.2362C78.6881 10.3425 78.2361 10.5127 77.7363 10.7467L77.146 9.55024C77.7628 9.26309 78.3371 9.05571 78.8689 8.92809C79.4006 8.78984 79.9377 8.72071 80.4801 8.72071C81.5329 8.72071 82.3465 8.97063 82.9208 9.47048C83.5057 9.97032 83.7982 10.6829 83.7982 11.6081V17H82.2348V16.2981C81.8732 16.5852 81.4851 16.7979 81.0703 16.9362C80.6555 17.0744 80.2036 17.1436 79.7144 17.1436ZM78.2627 14.639C78.2627 15.0325 78.4275 15.3516 78.7572 15.5962C79.0975 15.8302 79.5389 15.9471 80.0813 15.9471C80.5067 15.9471 80.8948 15.8887 81.2458 15.7717C81.6074 15.644 81.9371 15.4473 82.2348 15.1814V13.8095C81.9264 13.6287 81.6021 13.5011 81.2617 13.4267C80.9321 13.3416 80.5598 13.299 80.1451 13.299C79.5602 13.299 79.0975 13.4213 78.7572 13.666C78.4275 13.8999 78.2627 14.2243 78.2627 14.639Z" /> </svg>`

const STYLES = `@font-face{font-family:"Red Hat Display";src:url("/fonts/RedHatDisplay-Regular.ttf") format("truetype");font-weight:400;font-display:swap}
@font-face{font-family:"Red Hat Display";src:url("/fonts/RedHatDisplay-SemiBold.ttf") format("truetype");font-weight:600;font-display:swap}
:root{color-scheme:light;--bg:#fff;--surface:#f5f5f5;--hover:#f1f1f1;--text:#0a0a0a;--muted:#737373;--border:#e5e5e5;--button:#0a0a0a;--button-text:#fff;--error-bg:#fff3e6;--error:#8a4200;--brand:#00b869;font-family:"Red Hat Display",system-ui,sans-serif;font-size:16px;line-height:1.5;-webkit-font-smoothing:antialiased}
*,*::before,*::after{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text)}h1,p{margin:0}
.page{min-height:100vh;display:flex;align-items:flex-start;justify-content:center;padding:10vh 24px 48px}
.card{width:100%;max-width:420px;border:1px solid var(--border);border-radius:24px;padding:40px 32px 36px}
.logo{display:block;height:24px;width:auto;margin:0 auto 28px}.logo-mark{fill:var(--brand)}.logo-wordmark{fill:var(--text)}
h1{margin-bottom:24px;font-size:24px;font-weight:600;line-height:1.25;text-align:center;overflow-wrap:anywhere}
.card>p{margin-bottom:16px;text-align:center;color:var(--muted)}.notice{padding:14px 18px;border-radius:12px;background:var(--error-bg);color:var(--error);font-size:14px;margin-bottom:20px}
.stack{display:flex;flex-direction:column;gap:12px;margin-top:8px}
.button{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:48px;padding:10px 20px;border:1px solid transparent;border-radius:999px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.button-primary{background:var(--button);color:var(--button-text)}.button-primary:hover{opacity:.8}
.button-secondary{background:var(--surface);color:var(--text);border-color:var(--border)}.button-secondary:hover{background:var(--hover)}`

/** The only script a page may run: press its `#auto-submit` button, which submits the button's form with the button's value. */
const AUTO_SUBMIT_SCRIPT = `document.getElementById("auto-submit").click()`
const AUTO_SUBMIT_SCRIPT_HASH = `'sha256-${createHash("sha256").update(AUTO_SUBMIT_SCRIPT).digest("base64")}'`
/** An origin as it may appear in a CSP source list: scheme, host and optional port, nothing else. */
const CSP_ORIGIN = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i

/** The origin of `uri` when it can stand in a CSP source list (see `renderPage`'s `autoSubmit`), else null. */
export function cspOrigin(uri: string): string | null {
  let origin: string
  try {
    origin = new URL(uri).origin
  } catch {
    return null
  }
  return CSP_ORIGIN.test(origin) ? origin : null
}

/** Escape text for HTML. */
export function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[char]!)
}

export interface RenderedPage {
  html: string
  headers: Record<string, string>
}

/**
 * A page in the sign-in page's style. `title` and `paragraphs` are fixed text
 * (escaped anyway); `bodyHtml` is trusted markup built by Core (a form).
 *
 * `autoSubmit` makes the page press its `#auto-submit` button (in
 * `bodyHtml`) as soon as it loads, so the button stays as the fallback when
 * script does not run. `redirectsTo` is the origin the submitted form's
 * response sends the browser on to, which browsers check against
 * `form-action`; it must be a bare origin, and is refused otherwise.
 */
export function renderPage(opts: {
  title: string
  paragraphs?: string[]
  notice?: string
  bodyHtml?: string
  autoSubmit?: {redirectsTo: string}
}): RenderedPage {
  const redirectsTo = opts.autoSubmit?.redirectsTo
  if (redirectsTo !== undefined && !CSP_ORIGIN.test(redirectsTo)) throw new Error("renderPage: autoSubmit.redirectsTo must be an origin")
  const nonce = randomBytes(16).toString("base64")
  const paragraphs = (opts.paragraphs ?? []).map(text => `<p>${htmlEscape(text)}</p>`).join("")
  const notice = opts.notice ? `<p class="notice" role="alert">${htmlEscape(opts.notice)}</p>` : ""
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${htmlEscape(opts.title)}</title>
<style nonce="${nonce}">${STYLES}</style>
</head>
<body>
<main class="page"><div class="card">${LOGO}<h1>${htmlEscape(opts.title).replace(/\.(?=\w)/g, ".<wbr>")}</h1>${notice}${paragraphs}${opts.bodyHtml ?? ""}</div></main>
${opts.autoSubmit ? `<script>${AUTO_SUBMIT_SCRIPT}</script>\n` : ""}</body>
</html>
`
  return {
    html,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": [
        "default-src 'none'",
        ...(opts.autoSubmit ? [`script-src ${AUTO_SUBMIT_SCRIPT_HASH}`] : []),
        `style-src 'nonce-${nonce}'`,
        "font-src 'self'",
        "img-src 'self' data:",
        redirectsTo ? `form-action 'self' ${redirectsTo}` : "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    },
  }
}
