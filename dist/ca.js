// ContinuSI official contract address: a copyable chip in the homepage hero and the footer.
(() => {
  const CA = "6XiUs8epU4LZkXfNFZpK9ZkWr1QWRcNq83VkxCmypump";
  const style = document.createElement("style");
  style.textContent = ".ca-chip{display:inline-flex;align-items:center;gap:10px;margin-top:26px;padding:9px 13px;border:1px solid #ffffff55;border-radius:4px;background:#0f141633;color:inherit;font-size:13px;text-align:left;max-width:100%;backdrop-filter:blur(6px);cursor:pointer}.ca-chip span{opacity:.72;letter-spacing:.04em}.ca-chip code{font:12px/1.3 ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}.ca-chip em{font-style:normal;text-decoration:underline;text-underline-offset:3px;white-space:nowrap}.ca-chip:hover{border-color:currentColor}.scene-text .ca-chip{align-self:flex-start}.footer-ca{grid-column:1/-1}.footer-ca .ca-chip{margin-top:0;border-color:#b9b2a5;background:transparent;color:var(--ink)}";
  document.head.append(style);
  const chip = () => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ca-chip";
    b.setAttribute("data-copy-ca", "");
    b.setAttribute("aria-label", "Copy the ContinuSI contract address");
    b.innerHTML = `<span>CA</span><code>${CA}</code><em>Copy</em>`;
    return b;
  };
  const place = () => {
    const hero = document.querySelector('.scene-text[data-scene="0"]');
    if (hero && !hero.querySelector(".ca-chip")) hero.append(chip());
    const footer = document.getElementById("footer");
    if (footer && !footer.querySelector(".ca-chip")) {
      const wrap = document.createElement("div");
      wrap.className = "footer-ca";
      wrap.append(chip());
      const bottom = footer.querySelector(".footer-bottom");
      bottom ? footer.insertBefore(wrap, bottom) : footer.append(wrap);
    }
  };
  new MutationObserver(place).observe(document.body, { childList: true, subtree: true });
  place();
  document.addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest("[data-copy-ca]");
    if (!b) return;
    const em = b.querySelector("em");
    const done = (t) => { if (em) { em.textContent = t; setTimeout(() => (em.textContent = "Copy"), 1800); } };
    (navigator.clipboard ? navigator.clipboard.writeText(CA) : Promise.reject()).then(() => done("Copied"), () => done("Select to copy"));
  });
})();
