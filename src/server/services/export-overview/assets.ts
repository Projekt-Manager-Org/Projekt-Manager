/**
 * Style and search script of the overview page. Constants only: the page puts
 * them in unescaped (AC-912).
 */

export const OVERVIEW_CSS = `
:root{--ink:#1f2421;--soft:#5c655f;--line:#d9ddd8;--bg:#f4f5f2;--link:#0b57a4;--warn:#8a2f00}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 "Segoe UI",system-ui,sans-serif;color:var(--ink);background:var(--bg);overflow-wrap:anywhere}
main,header>div{max-width:960px;margin:0 auto;padding:0 20px}
header{background:#fff;border-bottom:1px solid var(--line);padding:22px 0}
h1{font-size:26px;margin:0}
h2{font-size:21px;margin:36px 0 8px}
h3{font-size:19px;margin:0 0 8px}
h4{font-size:16px;margin:0 0 6px}
h5{font-size:14px;margin:12px 0 4px}
a{color:var(--link)}
p{margin:6px 0}
.asOf{font-size:17px}
.meta{color:var(--soft);font-size:14px}
.text{white-space:pre-wrap}
.bar{position:sticky;top:0;background:#d9ddd8;padding:12px 0;z-index:2;border-bottom:1px solid #b5beb5;box-shadow:0 2px 6px rgba(0,0,0,.12)}
.bar-inner{max-width:960px;margin:0 auto;padding:0 20px;display:flex;gap:18px;align-items:center;flex-wrap:wrap}
.search{position:relative;display:flex;flex:1 1 260px}
.search input{font:inherit;width:100%;padding:9px 38px 9px 12px;border:1px solid #8b948d;border-radius:4px;background:#fff}
.search input::-webkit-search-cancel-button{display:none}
.search button{position:absolute;right:4px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:var(--soft);font-size:20px;line-height:1;padding:4px 8px;cursor:pointer;border-radius:3px}
.search button:hover{color:var(--ink)}
.gap{color:var(--warn);font-weight:600}
.gaps{border:2px solid var(--warn);background:#fff;padding:10px 16px;margin:20px 0;border-radius:4px}
.customer{background:#fff;border:1px solid var(--line);border-radius:4px;padding:16px 20px;margin:12px 0}
.customer,.project{scroll-margin-top:80px}
.project{border-top:1px solid var(--line);margin-top:14px;padding-top:12px}
.no{color:var(--soft);font-weight:400}
.state{font-weight:400;font-size:13px;border:1px solid var(--line);border-radius:3px;padding:1px 7px;margin-left:10px;white-space:nowrap}
dl{display:grid;grid-template-columns:140px 1fr;margin:0;gap:2px 12px}
dt{color:var(--soft)}
dd{margin:0}
.plain{margin:0;padding:0;list-style:none}
.photos{display:flex;flex-wrap:wrap;gap:8px}
.photos a{width:150px;font-size:13px;text-align:center;color:var(--soft);text-decoration:none}
.photos img{display:block;width:150px;height:112px;object-fit:cover;background:#e4e7e2;font-size:11px}
.videos{display:flex;flex-wrap:wrap;gap:8px}
.videos a{display:flex;flex-direction:column;align-items:center;justify-content:center;width:150px;min-height:112px;padding:8px;border:1px solid var(--line);border-radius:3px;background:#e4e7e2;font-size:13px;text-align:center;color:var(--soft);text-decoration:none}
.videos .play{font-size:26px;line-height:1;color:var(--ink)}
.videos .name{color:var(--link)}
.scroll{overflow-x:auto;background:#fff;border:1px solid var(--line);border-radius:4px}
table{border-collapse:collapse;width:100%;overflow-wrap:normal}
th,td{text-align:left;padding:7px 12px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
th{font-weight:600;font-size:14px;color:var(--soft)}
.num{text-align:right;white-space:nowrap}
td:first-child{white-space:nowrap}
footer{margin:40px 0;border-top:1px solid var(--line);padding-top:12px}
[hidden]{display:none!important}
@media(max-width:600px){dl{grid-template-columns:1fr}dt{margin-top:6px;font-size:14px}}
@media print{.bar{display:none}.customer{border:0;padding:0}body{background:#fff}}
`;

/** Hides each `[data-find]` whose text lacks one of the words, and each part left empty. */
export const OVERVIEW_SEARCH = `
const query = document.getElementById('suche');
const clear = document.getElementById('leeren');
const nothing = document.getElementById('nichts');
const items = [...document.querySelectorAll('[data-find]')].map((e) => [e, e.textContent.toLowerCase()]);
function filter() {
  const words = query.value.toLowerCase().split(/\\s+/).filter(Boolean);
  let found = 0;
  for (const [element, text] of items) {
    const match = words.every((word) => text.includes(word));
    element.hidden = !match;
    if (match) found++;
  }
  nothing.hidden = found > 0 || words.length === 0;
  for (const part of document.querySelectorAll('.part')) {
    part.hidden = words.length > 0 && !part.querySelector('[data-find]:not([hidden])');
  }
  clear.hidden = query.value === '';
}
query.addEventListener('input', filter);
query.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && query.value !== '') {
    e.preventDefault();
    query.value = '';
    filter();
  }
});
clear.addEventListener('click', () => {
  query.value = '';
  filter();
  query.focus();
});
// After "Back" the browser may have filled the field in again.
addEventListener('pageshow', filter);
`;
