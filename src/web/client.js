// First on every page with a script. The page's own values come in CFG (src/app-page.ts).
const b64u = b =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const unb = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function post(u, b) {
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
function say(t) {
  document.getElementById('out').textContent = t;
}
// A passkey prompt over a challenge the server issued; what it returns goes back to the server to check.
async function passkey(c) {
  const cr = await navigator.credentials.get({
    publicKey: {
      challenge: unb(c.challenge),
      rpId: c.rpId,
      allowCredentials: c.ids.map(i => ({ type: 'public-key', id: unb(i) })),
      userVerification: 'required',
      timeout: 60000,
    },
  });
  return {
    id: cr.id,
    clientDataJSON: b64u(cr.response.clientDataJSON),
    authenticatorData: b64u(cr.response.authenticatorData),
    signature: b64u(cr.response.signature),
  };
}
