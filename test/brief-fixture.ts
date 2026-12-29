// The v2 editorial markup as the owner's phone got it on /briefs/95, rebuilt from what showed:
// stats and section numbers in spans that the model's own <style> laid out, which briefBody()
// takes away. The real brief is in the owner's database; this has its shape, not its content.
export const V2_BRIEF = `<!doctype html><html><head><style>.strip{display:flex}.stat span{display:block}.num{float:left}</style></head><body>
<p class="dek">Quiet morning: one review at ten, and Mysafe's health factor is holding.</p>
<div class="strip"><div class="stat"><span class="k">next up</span><span class="v">10:00a</span><span class="s">tailscale review</span></div><div class="stat"><span class="k">mysafe hf</span><span class="v">1.204</span><span class="s">17% to liq</span></div><div class="stat"><span class="k">replies owed</span><span class="v">2</span></div></div>
<h2><span class="num">01</span>Needs you</h2><ul><li>Reply to Sam about the lease <span class="tag">due today</span></li><li>Sign the W-9</li></ul>
<h2>02Today</h2><ul><li>10:00a tailscale review</li><li><b>1:30p</b> dentist</li></ul>
<h2>03 Alerts</h2><p>None overnight.</p>
<h2>04 Fleet</h2><table><tr><td>ganymede</td><td>ok</td></tr><tr><td>io</td><td>down</td></tr></table>
</body></html>`;
