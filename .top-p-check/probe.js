// This script runs exclusively inside the isolated fixture with synthetic accounts and mock IPC.
(async () => {
  const all = sel => [...document.querySelectorAll(sel)];
  const one = sel => document.querySelector(sel);
  const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
  const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
  const report = { mode, theme, privacy, language:q.get('lang'), checks:[] };
  const check = (ok,label) => { if(!ok) throw Error(label); report.checks.push(label); };
  const until = async (fn,label) => { for(let i=0;i<180;i++){ const r=fn(); if(r) return r; await pause(65); } throw Error('timeout '+label); };
  const show = node => { node.scrollIntoView({block:'center',behavior:'instant'}); return node; };
  const zero = () => {
    const forbidden = window.calls.filter(x=>/pelican_(start|retry|fingerprint_prepare_challenges|fingerprint_data_refresh)$/.test(x.cmd));
    report.modelCalls=forbidden.length;
    check(!forbidden.length,'No model requests or bank refresh');
  };
  const warning = node => text(node.querySelector('.codex-top-p-drift'));
  const sampleCheck = node => {
    check(text(node).includes('1.00 / 0.98 / —'),'Samples in original order');
    check(node.querySelectorAll('.codex-top-p-drift').length===1 && warning(node)==='样本 2 · 疑似降智','One short warning for sample 2');
  };
  try {
    let focus;
    if(mode==='detail') {
      await until(()=>all('.codex-request-attempt-content').length===5,'attempts');
      const rows=all('.codex-request-attempt-content');
      const reviewButton=rows[0].querySelector('.codex-top-p-review');
      check(reviewButton && !reviewButton.disabled,'Eligible review');
      check(rows.filter(warning).length===1 && all('.codex-top-p-review').length===1,'Only one warning and review entry');
      check(!rows[3].querySelector('.codex-top-p'),'Missing value hidden');
      const line=i=>text(rows[i].querySelector('.codex-top-p-line'));
      report.observed=rows.map((r,i)=>line(i));
      check(/0[.,]98/.test(line(0)) && /1[.,]00/.test(line(0)) && /1[.,]00/.test(line(1)) && /0[.,]995/.test(line(2)) && /0[.,]00/.test(line(4)),'Original values, reference, zero and conflict');
      if(privacy){
        check(theme==='dark' && !document.body.innerText.includes('@example.invalid'),'Dark theme and masked account labels');
      } else {
        check(warning(rows[0])==='疑似降智','Exact short Chinese warning');
        check(line(2).includes('响应数据不一致'),'Conflict label without warning');
      }
      focus=show(reviewButton);
      if(q.has('review')){
        const openReview=async()=>{
          const b=await until(()=>one('.codex-top-p-review:not(:disabled)'),'review button'); b.click();
          await until(()=>one('.pelican-setup') && document.body.innerText.includes('开始指纹检测会消耗账号额度'),'setup');
          const state=window.store.getState();
          check(state.testMode==='fingerprint' && state.sourceMode==='accounts' && state.selectedAccountIds.join(',')==='beta' && state.providerTargets.length===0 && state.draft.model==='gpt-6.3-astra','Actual attempt account, model and fingerprint mode');
          check(!one('.codex-request-detail-modal'),'Request modal closed');
          check(all('.pelican-account-choice input:checked').length===1 && text(one('.pelican-account-choice input:checked').closest('label')).includes('beta'),'Selected row is beta');
          zero();
        };
        await openReview(); one('.pelican-header .pelican-actions button:last-child').click();
        await until(()=>!one('.pelican-setup'),'cancel'); zero();
        window.showDetail(); await openReview();
        focus=show(all('.pelican-muted').find(el=>el.textContent.includes('开始指纹检测会消耗账号额度')));
      }
    } else if(mode==='monitor'){
      await until(()=>all('.pelican-monitor-log').length===5,'monitor records');
      const rows=all('.pelican-monitor-log'); sampleCheck(rows[0]);
      check(!rows[3].querySelector('.codex-top-p'),'Legacy record stays empty');
      check(text(rows[2]).includes('响应数据不一致') && !warning(rows[2]),'Conflicts stay separate');
      check(text(rows[0]).includes('推理题') && text(rows[0]).includes('模型指纹'),'Reasoning and fingerprint separated');
      focus=show(rows[0].querySelector('.codex-top-p-drift'));
    } else if(mode==='fingerprint'){
      const card=await until(()=>one('.codex-top-p'),'fingerprint card');sampleCheck(card);
      one('.pelican-fp-actions button').click();
      const tab=await until(()=>all('.pelican-fp-detail-tabs button')[1],'sample tab');tab.click();
      await until(()=>all('.pelican-fp-detail-dialog details.pelican-score').length===3,'sample rows');
      const samples=all('.pelican-fp-detail-dialog details.pelican-score');samples[0].open=false; samples[1].open=true;
      check(text(samples[0].querySelector('.codex-top-p')).includes('1.00') && text(samples[1].querySelector('.codex-top-p')).includes('0.98') && !samples[2].querySelector('.codex-top-p'),'Detail uses same-index fallback');
      check(!warning(samples[1]),'No duplicate warning in sample detail');
      focus=show(samples[1].querySelector('.codex-top-p'));
    } else if(mode==='reasoning'){
      focus=show(await until(()=>one('.codex-top-p-drift'),'reasoning card'));
      check(text(focus)==='疑似降智' && text(one('.codex-top-p')).includes('0.98'),'Reasoning result and label');
    } else throw Error('Unexpected mode');
    await pause(500); show(focus);await pause(180); zero();
    const rect=focus.getBoundingClientRect(); report.viewport=[innerWidth,innerHeight];report.focusText=text(focus);
    check(rect.width>0 && rect.height>0 && rect.top>=-1 && rect.bottom<=innerHeight+1 && rect.left>=-1 && rect.right<=innerWidth+1,'Focused observation fits viewport');
    check(document.documentElement.scrollWidth<=innerWidth+1,'No page overflow');
    window.__topPResult={...report,ok:true};
  } catch(e){ window.__topPResult={...report,ok:false,error:String(e),page:document.body.innerText.slice(-1600)}; }
})();
