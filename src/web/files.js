// The files page: each row's buttons. Deleting moves a file to Recently deleted, where it can be put back.
document.addEventListener('click', async e => {
  const b = e.target.closest('button[data-do]');
  if (!b) return;
  if (b.dataset.ask && !confirm(b.dataset.ask)) return;
  b.disabled = true;
  try {
    const j = await post(CFG.files, { action: b.dataset.do, id: b.dataset.id });
    const row = b.closest('li');
    if (row) row.remove();
    say(j.message);
    if (b.dataset.reload) location.reload();
  } catch (x) {
    say('Not done: ' + x.message);
    b.disabled = false;
  }
});
for (const i of document.querySelectorAll('.thumb img')) i.addEventListener('error', () => i.remove());
