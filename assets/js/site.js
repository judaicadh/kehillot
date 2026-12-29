/* Shared navigation and lightweight view controls; ordinary links work without JS. */
(() => {
  document.body.classList.add('js-site');
  const toggle=document.querySelector('#nav-toggle');
  if(toggle){
    toggle.hidden=false;
    toggle.addEventListener('click',()=>{const open=toggle.getAttribute('aria-expanded')!=='true';toggle.setAttribute('aria-expanded',String(open));document.querySelector('.site-header').classList.toggle('menu-open',open);});
    document.addEventListener('keydown',event=>{if(event.key==='Escape' && toggle.getAttribute('aria-expanded')==='true'){toggle.click();toggle.focus();}});
  }
  // Footer groups are columns on wide screens and an accordion on small ones.
  const wide=window.matchMedia('(min-width:900px)');
  const setFooterGroups=()=>document.querySelectorAll('.footer-group').forEach(group=>{group.open=wide.matches;});
  wide.addEventListener('change',setFooterGroups);setFooterGroups();
  document.querySelectorAll('[data-map-switch]').forEach(select=>select.addEventListener('change',()=>{
    const target=new URL(select.value,location.href), current=new URLSearchParams(location.hash.slice(1)), next=new URLSearchParams();
    ['city','from','to'].forEach(key=>{if(current.has(key))next.set(key,current.get(key));});
    target.hash=next.toString();if(new URLSearchParams(location.search).get('terrain')==='1')target.searchParams.set('terrain','1');location.assign(target.href);
  }));
  document.querySelectorAll('[data-map-type-link]').forEach(link=>link.addEventListener('click',()=>{
    const target=new URL(link.getAttribute('href'),location.href), current=new URLSearchParams(location.hash.slice(1)), next=new URLSearchParams();
    ['city','from','to','q'].forEach(key=>{if(current.has(key))next.set(key,current.get(key));});
    target.hash=next.toString();if(new URLSearchParams(location.search).get('terrain')==='1')target.searchParams.set('terrain','1');link.href=target.href;
  }));
  const typePicker=document.querySelector('.map-type-picker');
  if(typePicker){
    document.addEventListener('click',event=>{if(!typePicker.contains(event.target))typePicker.open=false;});
    document.addEventListener('keydown',event=>{if(event.key==='Escape' && typePicker.open){typePicker.open=false;typePicker.querySelector('summary').focus();}});
  }
  // A shared claim or subscriber fragment opens its surrounding disclosures.
  function revealFragment() {
    let id; try { id=decodeURIComponent(location.hash.slice(1)); } catch { return; }
    const target=document.getElementById(id); if(!target)return;
    let opened = false;
    for (let parent = target; parent; parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS' && !parent.open) {
        parent.open = true;
        opened = true;
      }
    }
    if (opened || id.startsWith('claim-') || id === 'h-readers') target.scrollIntoView();
  }
  window.addEventListener('hashchange',revealFragment);revealFragment();
  const views=[...document.querySelectorAll('.viz-block')];
  const tabs=[...document.querySelectorAll('.viz-view-tabs a')];
  if(views.length && tabs.length){
    function showView(){
      const id=location.hash.slice(1), target=document.getElementById(id), chosen=views.find(view=>view.id===id || (target && view.contains(target)))||views[0];
      views.forEach(view=>view.hidden=view!==chosen);
      tabs.forEach(tab=>{if(tab.getAttribute('href')==='#'+chosen.id)tab.setAttribute('aria-current','page');else tab.removeAttribute('aria-current');});
      window.dispatchEvent(new Event('resize'));
    }
    window.addEventListener('hashchange',showView);showView();
  }
})();
