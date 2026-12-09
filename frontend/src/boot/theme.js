try {
  var style = document.documentElement.style;
  var kept = JSON.parse(localStorage.getItem('settings.themeVars') || 'null');
  if (kept && kept.vars) {
    for (var name in kept.vars) style.setProperty(name, kept.vars[name]);
    if (kept.scheme) style.setProperty('color-scheme', kept.scheme);
  }
  var size = JSON.parse(localStorage.getItem('settings.textSize') || 'null');
  if ([80, 90, 110, 125].indexOf(size) !== -1) style.setProperty('font-size', size + '%');
} catch {}
try {
  var shape = JSON.parse(localStorage.getItem('settings.shape') || 'null');
  if (shape !== 'block') document.documentElement.dataset.shape = shape === 'soft' ? 'soft' : 'bubble';
} catch {
  document.documentElement.dataset.shape = 'bubble';
}
