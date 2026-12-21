// ?theme=light|dark overrides the system setting, for previews.
var t = new URLSearchParams(location.search).get('theme');
if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
document.addEventListener('DOMContentLoaded', function () {
  var yr = document.getElementById('yr');
  if (yr) yr.textContent = new Date().getFullYear();
  var menu = document.getElementById('menu');
  // A link to a section of the same page would otherwise leave the menu open over it.
  if (menu && menu.hidePopover) menu.addEventListener('click', function (e) {
    if (e.target.closest('a') && menu.matches(':popover-open')) menu.hidePopover();
  });
});
// A link to an optional part of a page opens that part.
function openLinked() {
  var el = location.hash && document.getElementById(location.hash.slice(1));
  if (el && el.tagName === 'DETAILS') { el.open = true; el.scrollIntoView(); }
}
addEventListener('DOMContentLoaded', openLinked);
addEventListener('hashchange', openLinked);
