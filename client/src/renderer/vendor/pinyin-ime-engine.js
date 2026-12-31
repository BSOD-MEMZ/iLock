(()=>{var at=Object.create;var Ae=Object.defineProperty;var ot=Object.getOwnPropertyDescriptor;var lt=Object.getOwnPropertyNames;var ht=Object.getPrototypeOf,dt=Object.prototype.hasOwnProperty;var ut=(e=>typeof require<"u"?require:typeof Proxy<"u"?new Proxy(e,{get:(t,i)=>(typeof require<"u"?require:t)[i]}):e)(function(e){if(typeof require<"u")return require.apply(this,arguments);throw Error('Dynamic require of "'+e+'" is not supported')});var pt=(e,t)=>()=>(e&&(t=e(e=0)),t);var ct=(e,t)=>()=>(t||e((t={exports:{}}).exports,t),t.exports);var ft=(e,t,i,n)=>{if(t&&typeof t=="object"||typeof t=="function")for(let r of lt(t))!dt.call(e,r)&&r!==i&&Ae(e,r,{get:()=>t[r],enumerable:!(n=ot(t,r))||n.enumerable});return e};var gt=(e,t,i)=>(i=e!=null?at(ht(e)):{},ft(t||!e||!e.__esModule?Ae(i,"default",{value:e,enumerable:!0}):i,e));function yt(e){mt=e}function _t(e){let t=new Map;for(let i in e){let n=e[i];if(n)for(let r of n){let s=t.get(r.w);(s===void 0||r.f>s)&&t.set(r.w,r.f)}}return t}function vt(e){let t=new Map;for(let i in e){let n=e[i];if(n)for(let r of n){let s=t.get(r.w);s?s.push(i):t.set(r.w,[i])}}return t}function Pe(){return{children:new Map,keysUnderPrefix:[]}}function bt(e){let t=Pe();for(let i in e){if(!e[i])continue;let n=t;n.keysUnderPrefix.push(i);for(let r of i){let s=n.children.get(r);s||(s=Pe(),n.children.set(r,s)),n=s,n.keysUnderPrefix.push(i)}}return t}function Et(e,t){let i=e;for(let n of t)if(i=i.children.get(n),!i)return[];return i.keysUnderPrefix}function St(e){let t=e,i=_t(t),n=vt(t),r=bt(t),s=new Map,l=new Set(Object.keys(t).filter(o=>/^[a-z]{1,6}$/.test(o)&&/[aeiouv]/.test(o)));function a(o){let d=new Map;for(let p of o)for(let h of p){let c=d.get(h.w);(c===void 0||h.f>c)&&d.set(h.w,h.f)}return Array.from(d.entries()).sort((p,h)=>h[1]-p[1]).map(([p,h])=>({w:p,f:h}))}function u(o){let d=s.get(o);if(d)return d;let p=[],h=t[o];if(h)p.push(h);else{let y=Et(r,o);for(let v of y){let g=t[v];g&&p.push(g)}}let c=a(p);return s.set(o,c),c}function P(o){return n.get(o)??[]}function _(o){let d=new Map,p=h=>{if(h===o.length)return[];let c=d.get(h);if(c!==void 0)return c;for(let y=Math.min(o.length,h+6);y>h;y--){let v=o.substring(h,y);if(!l.has(v))continue;let g=p(y);if(g){let L=[v,...g];return d.set(h,L),L}}return d.set(h,null),null};return p(0)}function f(o,d){if(o.startsWith(d))return d.length;let p=_(d);if(!p)return 0;let h=0,c=(y,v)=>{if(v>h&&(h=v),y>=p.length||v>=o.length)return;let g=p[y];o.startsWith(g,v)&&c(y+1,v+g.length),o[v]===g[0]&&c(y+1,v+1)};return c(0,0),h}function S(o,d){if(!o||!d)return 0;let p=0,h=0;for(;p<o.length&&h<d.length;){let c=o[p];for(;h<d.length&&d[h]!==c;)h+=1;if(h>=d.length)break;p+=1,h+=1}return p}function $(o,d,p,h){let c=d.get(p);if(c===void 0){d.set(p,o.length),o.push({word:p,matchedLength:h});return}h>o[c].matchedLength&&(o[c]={...o[c],matchedLength:h})}function C(o){return i.get(o)??0}function M(o,d){let p=d<=2,h=c=>{let y=C(c.word);return p&&c.word.length===1&&(y+=5e4),y};return[...o].sort((c,y)=>y.matchedLength!==c.matchedLength?y.matchedLength-c.matchedLength:h(y)-h(c))}function b(o,d){if(d>2||o.length===0)return o;let p=o.slice(0,Math.min(o.length,10)),h=p.filter(L=>L.word.length===1).length;if(h>=2)return o;let c=2-h,y=o.slice(p.length).filter(L=>L.word.length===1).slice(0,c);if(y.length===0)return o;let v=[...o];for(let L of y){let R=v.indexOf(L);R>=0&&v.splice(R,1)}let g=Math.min(v.length,Math.max(2,h));return v.splice(g,0,...y),v}function x(o,d,p){let h=d.toLowerCase().replace(/'/g,"");if(!h)return 0;let c=p,y=P(o);for(let v of y){let g=Math.max(f(h,v),S(h,v));g>c&&(c=g)}return c}function k(o){if(!o)return{candidates:[]};let d=o.toLowerCase().replace(/'/g,""),p=[],h=new Map,c=u(d);for(let{w:g}of c)$(p,h,g,d.length);if(d.length>=2)for(let g=1;g<d.length;g++){let L=d.substring(0,g),R=u(L);g===1&&d.length>g&&R.length>200&&(R=R.slice(0,200));for(let{w:ce}of R)$(p,h,ce,g)}if(p.length===0)for(let g=d.length-1;g>=1;g--){let L=d.substring(0,g),R=u(L);if(R.length>0){for(let{w:ce}of R)$(p,h,ce,g);break}}let y=M(p,d.length),v=b(y,d.length);return v.length<=300?{candidates:v}:{candidates:v.slice(0,300)}}return{getCandidates:k,computeMatchedLength:x}}function ve(e){let t=xe.get(e);if(t)return t;let i=St(e);return xe.set(e,i),i}function Z(e){return Number.isFinite(e)?Math.min(9,Math.max(1,Math.floor(e))):5}function Ce(e){if(["=",".","-",","].includes(e.key)||e.key==="+"||e.key==="_")return!0;let t=e.code;return t==="Equal"||t==="Minus"||t==="Period"||t==="Comma"||t==="NumpadSubtract"||t==="NumpadAdd"||t==="NumpadDecimal"}function $t(e){if(e.key==="="||e.key==="."||e.key==="+")return!0;let t=e.code;return t==="Equal"||t==="Period"||t==="NumpadAdd"||t==="NumpadDecimal"}function wt(e){if(e.key==="-"||e.key===","||e.key==="_")return!0;let t=e.code;return t==="Minus"||t==="Comma"||t==="NumpadSubtract"}function Me(e,t){let i=parseInt(e,10);return/^[1-9]$/.test(e)&&i>=1&&i<=t}function At(e){return e==="ShiftLeft"||e==="ShiftRight"}function Le(e){if(At(e.code))return!0;if(e.key!=="Shift")return!1;let t=(e.code??"").trim();return!t||t==="Unidentified"||t==="Shift"}function Tt(){let e,t;return{promise:new Promise((i,n)=>{e=i,t=n}),resolve:e,reject:t}}function et(e,t){if(!Se(e)||!e.hasOwnProperty("raw"))throw Error("invalid template strings array");return ze!==void 0?ze.createHTML(t):t}function j(e,t,i=e,n){if(t===K)return t;let r=n!==void 0?i._$Co?.[n]:i._$Cl,s=ne(t)?void 0:t._$litDirective$;return r?.constructor!==s&&(r?._$AO?.(!1),s===void 0?r=void 0:(r=new s(e),r._$AT(e,i,n)),n!==void 0?(i._$Co??=[])[n]=r:i._$Cl=r),r!==void 0&&(t=j(e,r._$AS(e,t.values),r,n)),t}function di(e){this._$AN!==void 0?(de(this),this._$AM=e,nt(this)):this._$AM=e}function ui(e,t=!1,i=0){let n=this._$AH,r=this._$AN;if(r!==void 0&&r.size!==0)if(t)if(Array.isArray(n))for(let s=i;s<n.length;s++)te(n[s],!1),de(n[s]);else n!=null&&(te(n,!1),de(n));else te(this,e)}function mi(e){if(e===null)return!0;let t=e.trim().toLowerCase();return!(t==="false"||t==="0"||t==="off"||t==="no"||t==="disabled")}function yi(e){if(e===null)return"top";let t=e.trim().toLowerCase();return rt.has(t)?t:"top"}function _i(e){return rt.has(e)?e:"top"}function vi(e){return e===null?"input":e.trim().toLowerCase()==="textarea"?"textarea":"input"}function bi(e){if(e===null)return Z(5);let t=Number.parseInt(e.trim(),10);return Number.isNaN(t)?Z(5):Z(t)}function $i(){return Si??=(async()=>{try{return(await import("pinyin-ime/dictionary/google_pinyin_dict")).dict}catch{throw new Error("Failed to import default google dictionary")}})()}function W(...e){}var mt,xe,Pt,xt,T,w,H,se,ae,G,fe,V,oe,N,q,I,le,ke,De,Ct,Mt,m,be,Ge,Lt,kt,A,Re,Y,Dt,Rt,Ve,It,Ut,Nt,X,Ee,qe,Te,Ot,Ye,zt,Ie,Ft,Ht,Wt,Bt,Kt,jt,re,Ue,Gt,Vt,Q,ye,Je,Ne,B,ue,Oe,he,ze,Ze,U,Xe,qt,F,ie,ne,Se,Yt,ge,J,Fe,He,O,We,Be,Qe,Jt,D,K,E,Ke,z,Zt,_e,Xt,$e,pe,Qt,ei,ti,ii,ni,ri,we,ee,si,ai,oi,li,hi,te,de,nt,pi,ci,fi,gi,me,je,rt,Ei,Si,wi,Ai,st=pt(()=>{mt=null;xe=new WeakMap;Pt=class{options;listeners=new Set;pinyinInput="";pinyinCursorPosition=0;pinyinSelectionStart=0;pinyinSelectionEnd=0;candidates=[];page=0;pageSize=5;highlightedCandidateIndex=null;recomputeRafId=null;missPrefixLock=null;chineseMode=!0;shiftPhysicalDown=0;shiftGestureOtherKeySeen=!1;cachedSnapshot=null;constructor(e){this.options=e,this.pageSize=Z(e.pageSize??5)}setOptions(e){this.cancelScheduledRecompute(),this.options={...this.options,...e},e.pageSize!==void 0&&(this.pageSize=Z(e.pageSize),this.page=0),this.recomputeCandidates(),this.emit()}subscribe(e){return this.listeners.add(e),()=>this.listeners.delete(e)}getSnapshot(){if(this.cachedSnapshot===null){let e=this.candidates.slice(this.page*this.pageSize,(this.page+1)*this.pageSize);this.cachedSnapshot={pinyinInput:this.pinyinInput,pinyinCursorPosition:this.pinyinCursorPosition,pinyinSelectionStart:this.pinyinSelectionStart,pinyinSelectionEnd:this.pinyinSelectionEnd,candidates:this.candidates,displayCandidates:e,page:this.page,pageSize:this.pageSize,highlightedCandidateIndex:this.highlightedCandidateIndex,hasActiveComposition:this.pinyinInput.length>0,chineseMode:this.chineseMode}}return this.cachedSnapshot}emit(){this.cachedSnapshot=null;for(let e of this.listeners)e()}setPinyinSelection(e,t){let i=this.pinyinInput.length,n=Math.max(0,Math.min(i,e)),r=Math.max(0,Math.min(i,t));this.pinyinSelectionStart=Math.min(n,r),this.pinyinSelectionEnd=Math.max(n,r),this.pinyinCursorPosition=r}collapsePinyinSelection(e){this.setPinyinSelection(e,e)}hasPinyinSelection(){return this.pinyinSelectionStart!==this.pinyinSelectionEnd}replacePinyinSelection(e){let t=this.pinyinInput.substring(0,this.pinyinSelectionStart),i=this.pinyinInput.substring(this.pinyinSelectionEnd);this.pinyinInput=t+e+i,this.collapsePinyinSelection(t.length+e.length)}deleteSelectedPinyin(){return this.hasPinyinSelection()?(this.replacePinyinSelection(""),!0):!1}syncHighlightedCandidate(){if(this.candidates.length===0){this.highlightedCandidateIndex=null;return}if(this.highlightedCandidateIndex!==null&&this.highlightedCandidateIndex>=0&&this.highlightedCandidateIndex<this.candidates.length)return;let e=this.page*this.pageSize;this.highlightedCandidateIndex=Math.min(e,this.candidates.length-1)}cancelScheduledRecompute(){this.recomputeRafId!==null&&(cancelAnimationFrame(this.recomputeRafId),this.recomputeRafId=null)}flushRecomputeAndEmit(){this.cancelScheduledRecompute(),this.recomputeCandidates(),this.emit()}scheduleRecomputeAndEmit(){this.recomputeRafId===null&&(this.recomputeRafId=requestAnimationFrame(()=>{this.recomputeRafId=null,this.recomputeCandidates(),this.emit()}))}clearMissPrefixLock(){this.missPrefixLock=null}shouldSkipByMissPrefixLock(e){let t=this.missPrefixLock;return t?e.length>t.length&&e.startsWith(t):!1}updateMissPrefixLock(e){if(e.length===0){this.clearMissPrefixLock();return}if(this.candidates.length===0){(this.missPrefixLock===null||e.length<this.missPrefixLock.length||!e.startsWith(this.missPrefixLock))&&(this.missPrefixLock=e);return}this.clearMissPrefixLock()}recomputeCandidates(){let e=this.options.getEngine();if(!this.pinyinInput||!e){this.candidates=[],this.page=0,this.highlightedCandidateIndex=null,this.clearMissPrefixLock();return}if(this.shouldSkipByMissPrefixLock(this.pinyinInput)){this.candidates=[],this.page=0,this.highlightedCandidateIndex=null;return}this.candidates=e.getCandidates(this.pinyinInput).candidates;let t=Math.max(0,Math.ceil(this.candidates.length/this.pageSize)-1);this.page>t&&(this.page=t),this.updateMissPrefixLock(this.pinyinInput),this.syncHighlightedCandidate()}selectCandidate(e){this.cancelScheduledRecompute();let t=this.options.getEngine();if(!t)return;this.insertText(e.word);let i=t.computeMatchedLength(e.word,this.pinyinInput,e.matchedLength),n=this.pinyinInput.substring(i),r=n.startsWith("'")?n.substring(1):n;this.pinyinInput=r,this.collapsePinyinSelection(r.length),this.clearMissPrefixLock(),this.recomputeCandidates(),this.page=0,this.highlightedCandidateIndex=this.candidates.length>0?0:null,this.emit()}addPage(e){this.setPage(t=>Math.max(0,t+e))}setPage(e){let t=e(this.page),i=Math.max(0,Math.ceil(this.candidates.length/this.pageSize)-1);this.page=Math.min(i,Math.max(0,t)),this.highlightedCandidateIndex=this.candidates.length>0?Math.min(this.page*this.pageSize,this.candidates.length-1):null,this.emit()}insertText(e){let t=this.options.getElement();if(!t)return;let i=t.selectionStart??0,n=t.selectionEnd??i,r=String(this.options.getValue()||""),s=r.substring(0,i)+e+r.substring(n);this.options.onValueChange(s),requestAnimationFrame(()=>{t.selectionStart=t.selectionEnd=i+e.length,t.focus()})}commitPinyinBufferAsRaw(){this.insertText(this.pinyinInput),this.pinyinInput="",this.collapsePinyinSelection(0),this.clearMissPrefixLock(),this.recomputeCandidates(),this.emit()}resetShiftGestureState(){this.shiftPhysicalDown=0,this.shiftGestureOtherKeySeen=!1}handleBeforeInput(e){if(this.options.enabled===!1||e.inputType==="insertFromPaste"||e.inputType==="insertFromDrop"||e.inputType==="insertCompositionText"||e.inputType==="insertFromComposition"||e.inputType!=="insertText"||!e.data||e.data.length!==1)return;let t=e.data;if(this.pinyinInput.length>0){if(t===" "){e.preventDefault();return}if(Me(t,this.pageSize)){e.preventDefault();return}if(/^[=\-.,]$/.test(t)){e.preventDefault();return}}this.chineseMode&&/^[a-zA-Z']$/.test(t)&&e.preventDefault()}handleKeyUp(e){if(this.options.enabled===!1||!Le(e)||this.shiftPhysicalDown===0||(this.shiftPhysicalDown-=1,this.shiftPhysicalDown>0))return;let t=!this.shiftGestureOtherKeySeen;this.shiftGestureOtherKeySeen=!1,t&&(e.preventDefault(),this.pinyinInput.length>0?this.commitPinyinBufferAsRaw():(this.chineseMode=!this.chineseMode,this.emit()))}handleKeyDown(e){if(this.options.enabled===!1){this.options.onKeyDown?.(e);return}if(Le(e)){this.shiftPhysicalDown===0&&(this.shiftGestureOtherKeySeen=!1),this.shiftPhysicalDown++,this.options.onKeyDown?.(e);return}if(this.shiftPhysicalDown>0&&(this.shiftGestureOtherKeySeen=!0),this.pinyinInput.length>0&&Ce(e)&&(e.preventDefault(),e.stopPropagation()),this.pinyinInput.length>0){if(e.key.toLowerCase()==="a"&&e.ctrlKey&&!e.altKey&&!e.metaKey){e.preventDefault(),this.setPinyinSelection(0,this.pinyinInput.length),this.emit();return}if(/^[a-z']$/i.test(e.key)||this.flushRecomputeAndEmit(),e.key==="Backspace"){if(e.preventDefault(),this.deleteSelectedPinyin()){this.scheduleRecomputeAndEmit();return}this.pinyinCursorPosition>0&&(this.setPinyinSelection(this.pinyinCursorPosition-1,this.pinyinCursorPosition),this.deleteSelectedPinyin(),this.scheduleRecomputeAndEmit());return}if(e.key==="Delete"){if(e.preventDefault(),this.deleteSelectedPinyin()){this.scheduleRecomputeAndEmit();return}this.pinyinCursorPosition<this.pinyinInput.length&&(this.setPinyinSelection(this.pinyinCursorPosition,this.pinyinCursorPosition+1),this.deleteSelectedPinyin(),this.scheduleRecomputeAndEmit());return}if(e.key==="ArrowLeft"){e.preventDefault();let t=this.pinyinCursorPosition>0?this.pinyinCursorPosition-1:this.pinyinInput.length;if(e.shiftKey){let i=this.hasPinyinSelection()?this.pinyinSelectionStart:this.pinyinCursorPosition;this.setPinyinSelection(i,t)}else this.collapsePinyinSelection(t);this.emit();return}if(e.key==="ArrowRight"){e.preventDefault();let t=this.pinyinCursorPosition<this.pinyinInput.length?this.pinyinCursorPosition+1:0;if(e.shiftKey){let i=this.hasPinyinSelection()?this.pinyinSelectionEnd:this.pinyinCursorPosition;this.setPinyinSelection(i,t)}else this.collapsePinyinSelection(t);this.emit();return}if(e.key==="ArrowDown"){if(e.preventDefault(),this.candidates.length>0){let t=this.highlightedCandidateIndex??this.page*this.pageSize,i=Math.min(this.candidates.length-1,t+1);this.highlightedCandidateIndex=i,this.page=Math.floor(i/this.pageSize),this.emit()}return}if(e.key==="ArrowUp"){if(e.preventDefault(),this.candidates.length>0){let t=this.highlightedCandidateIndex??this.page*this.pageSize,i=Math.max(0,t-1);this.highlightedCandidateIndex=i,this.page=Math.floor(i/this.pageSize),this.emit()}return}if(e.key==="Enter"){e.preventDefault(),this.commitPinyinBufferAsRaw();return}if(e.key==="Escape"){e.preventDefault(),this.pinyinInput="",this.collapsePinyinSelection(0),this.clearMissPrefixLock(),this.recomputeCandidates(),this.emit();return}if(e.key===" "){if(e.preventDefault(),this.candidates.length>0){let t=this.highlightedCandidateIndex??this.page*this.pageSize,i=Math.min(Math.max(0,t),this.candidates.length-1);this.selectCandidate(this.candidates[i])}else this.insertText(this.pinyinInput),this.pinyinInput="",this.collapsePinyinSelection(0),this.clearMissPrefixLock(),this.recomputeCandidates(),this.emit();return}if(Me(e.key,this.pageSize)){e.preventDefault();let t=parseInt(e.key,10)-1,i=this.page*this.pageSize+t;i<this.candidates.length&&this.selectCandidate(this.candidates[i]);return}if($t(e)){(this.page+1)*this.pageSize<this.candidates.length&&this.setPage(t=>t+1);return}if(wt(e)){this.page>0&&this.setPage(t=>t-1);return}}if(this.chineseMode&&/^[a-z']$/i.test(e.key)&&!e.ctrlKey&&!e.altKey&&!e.metaKey){e.preventDefault(),e.stopPropagation();let t=e.key.toLowerCase();this.replacePinyinSelection(t),this.scheduleRecomputeAndEmit();return}this.pinyinInput.length>0&&Ce(e)||this.options.onKeyDown?.(e)}},xt=class{get shadowRoot(){return this.__host.__shadowRoot}constructor(e){this.ariaActiveDescendantElement=null,this.ariaAtomic="",this.ariaAutoComplete="",this.ariaBrailleLabel="",this.ariaBrailleRoleDescription="",this.ariaBusy="",this.ariaChecked="",this.ariaColCount="",this.ariaColIndex="",this.ariaColIndexText="",this.ariaColSpan="",this.ariaControlsElements=null,this.ariaCurrent="",this.ariaDescribedByElements=null,this.ariaDescription="",this.ariaDetailsElements=null,this.ariaDisabled="",this.ariaErrorMessageElements=null,this.ariaExpanded="",this.ariaFlowToElements=null,this.ariaHasPopup="",this.ariaHidden="",this.ariaInvalid="",this.ariaKeyShortcuts="",this.ariaLabel="",this.ariaLabelledByElements=null,this.ariaLevel="",this.ariaLive="",this.ariaModal="",this.ariaMultiLine="",this.ariaMultiSelectable="",this.ariaOrientation="",this.ariaOwnsElements=null,this.ariaPlaceholder="",this.ariaPosInSet="",this.ariaPressed="",this.ariaReadOnly="",this.ariaRelevant="",this.ariaRequired="",this.ariaRoleDescription="",this.ariaRowCount="",this.ariaRowIndex="",this.ariaRowIndexText="",this.ariaRowSpan="",this.ariaSelected="",this.ariaSetSize="",this.ariaSort="",this.ariaValueMax="",this.ariaValueMin="",this.ariaValueNow="",this.ariaValueText="",this.role="",this.form=null,this.labels=[],this.states=new Set,this.validationMessage="",this.validity={},this.willValidate=!0,this.__host=e}checkValidity(){return console.warn("`ElementInternals.checkValidity()` was called on the server.This method always returns true."),!0}reportValidity(){return!0}setFormValue(){}setValidity(){}},T=function(e,t,i,n,r){if(typeof t=="function"?e!==t||!0:!t.has(e))throw new TypeError("Cannot write private member to an object whose class did not declare it");return t.set(e,i),i},w=function(e,t,i,n){if(typeof t=="function"?e!==t||!n:!t.has(e))throw new TypeError("Cannot read private member from an object whose class did not declare it");return i==="m"?n:i==="a"?n.call(e):n?n.value:t.get(e)},De=e=>typeof e=="boolean"?e:e?.capture??!1,Ct=class{constructor(){this.__eventListeners=new Map,this.__captureEventListeners=new Map}addEventListener(e,t,i){if(t==null)return;let n=De(i)?this.__captureEventListeners:this.__eventListeners,r=n.get(e);if(r===void 0)r=new Map,n.set(e,r);else if(r.has(t))return;let s=typeof i=="object"&&i?i:{};s.signal?.addEventListener("abort",()=>this.removeEventListener(e,t,i)),r.set(t,s??{})}removeEventListener(e,t,i){if(t==null)return;let n=De(i)?this.__captureEventListeners:this.__eventListeners,r=n.get(e);r!==void 0&&(r.delete(t),r.size||n.delete(e))}dispatchEvent(e){let t=[this],i=this.__eventTargetParent;if(e.composed)for(;i;)t.push(i),i=i.__eventTargetParent;else for(;i&&i!==this.__host;)t.push(i),i=i.__eventTargetParent;let n=!1,r=!1,s=0,l=null,a=null,u=null,P=e.stopPropagation,_=e.stopImmediatePropagation;Object.defineProperties(e,{target:{get(){return l??a},...m},srcElement:{get(){return e.target},...m},currentTarget:{get(){return u},...m},eventPhase:{get(){return s},...m},composedPath:{value:()=>t,...m},stopPropagation:{value:()=>{n=!0,P.call(e)},...m},stopImmediatePropagation:{value:()=>{r=!0,_.call(e)},...m}});let f=(b,x,k)=>{typeof b=="function"?b(e):typeof b?.handleEvent=="function"&&b.handleEvent(e),x.once&&k.delete(b)},S=()=>(u=null,s=0,!e.defaultPrevented),$=t.slice().reverse();l=!this.__host||!e.composed?this:null;let C=b=>{for(a=this;a.__host&&b.includes(a.__host);)a=a.__host};for(let b of $){!l&&(!a||a===b.__host)&&C($.slice($.indexOf(b))),u=b,s=b===e.target?2:1;let x=b.__captureEventListeners.get(e.type);if(x){for(let[k,o]of x)if(f(k,o,x),r)return S()}if(n)return S()}let M=e.bubbles?t:[this];a=null;for(let b of M){!l&&(!a||b===a.__host)&&C(M.slice(0,M.indexOf(b)+1)),u=b,s=b===e.target?2:3;let x=b.__eventListeners.get(e.type);if(x){for(let[k,o]of x)if(f(k,o,x),r)return S()}if(n)return S()}return S()}},Mt=Ct,m={__proto__:null};m.enumerable=!0;Object.freeze(m);be=(I=class{constructor(e,t={}){if(H.set(this,!1),se.set(this,!1),ae.set(this,!1),G.set(this,!1),fe.set(this,Date.now()),V.set(this,!1),oe.set(this,void 0),N.set(this,void 0),q.set(this,void 0),this.NONE=0,this.CAPTURING_PHASE=1,this.AT_TARGET=2,this.BUBBLING_PHASE=3,arguments.length===0)throw new Error("The type argument must be specified");if(typeof t!="object"||!t)throw new Error('The "options" argument must be an object');let{bubbles:i,cancelable:n,composed:r}=t;T(this,H,!!n),T(this,se,!!i),T(this,ae,!!r),T(this,oe,`${e}`),T(this,N,null),T(this,q,!1)}initEvent(e,t,i){throw new Error("Method not implemented.")}stopImmediatePropagation(){this.stopPropagation()}preventDefault(){T(this,G,!0)}get target(){return w(this,N,"f")}get currentTarget(){return w(this,N,"f")}get srcElement(){return w(this,N,"f")}get type(){return w(this,oe,"f")}get cancelable(){return w(this,H,"f")}get defaultPrevented(){return w(this,H,"f")&&w(this,G,"f")}get timeStamp(){return w(this,fe,"f")}composedPath(){return w(this,q,"f")?[w(this,N,"f")]:[]}get returnValue(){return!w(this,H,"f")||!w(this,G,"f")}get bubbles(){return w(this,se,"f")}get composed(){return w(this,ae,"f")}get eventPhase(){return w(this,q,"f")?I.AT_TARGET:I.NONE}get cancelBubble(){return w(this,V,"f")}set cancelBubble(e){e&&T(this,V,!0)}stopPropagation(){T(this,V,!0)}get isTrusted(){return!1}},H=new WeakMap,se=new WeakMap,ae=new WeakMap,G=new WeakMap,fe=new WeakMap,V=new WeakMap,oe=new WeakMap,N=new WeakMap,q=new WeakMap,I.NONE=0,I.CAPTURING_PHASE=1,I.AT_TARGET=2,I.BUBBLING_PHASE=3,I);Object.defineProperties(be.prototype,{initEvent:m,stopImmediatePropagation:m,preventDefault:m,target:m,currentTarget:m,srcElement:m,type:m,cancelable:m,defaultPrevented:m,timeStamp:m,composedPath:m,returnValue:m,bubbles:m,composed:m,eventPhase:m,cancelBubble:m,stopPropagation:m,isTrusted:m});Ge=(ke=class extends be{constructor(e,t={}){super(e,t),le.set(this,void 0),T(this,le,t?.detail??null)}initCustomEvent(e,t,i,n){throw new Error("Method not implemented.")}get detail(){return w(this,le,"f")}},le=new WeakMap,ke);Object.defineProperties(Ge.prototype,{detail:m});Lt=be,kt=Ge;A=class{constructor(){this.STYLE_RULE=1,this.CHARSET_RULE=2,this.IMPORT_RULE=3,this.MEDIA_RULE=4,this.FONT_FACE_RULE=5,this.PAGE_RULE=6,this.NAMESPACE_RULE=10,this.KEYFRAMES_RULE=7,this.KEYFRAME_RULE=8,this.SUPPORTS_RULE=12,this.COUNTER_STYLE_RULE=11,this.FONT_FEATURE_VALUES_RULE=14,this.__parentStyleSheet=null,this.cssText=""}get parentRule(){return null}get parentStyleSheet(){return this.__parentStyleSheet}get type(){return 0}},A.STYLE_RULE=1,A.CHARSET_RULE=2,A.IMPORT_RULE=3,A.MEDIA_RULE=4,A.FONT_FACE_RULE=5,A.PAGE_RULE=6,A.NAMESPACE_RULE=10,A.KEYFRAMES_RULE=7,A.KEYFRAME_RULE=8,A.SUPPORTS_RULE=12,A.COUNTER_STYLE_RULE=11,A.FONT_FEATURE_VALUES_RULE=14;globalThis.Event??=Lt;globalThis.CustomEvent??=kt;Re=new WeakMap,Y=e=>{let t=Re.get(e);return t===void 0&&Re.set(e,t=new Map),t},Dt=class extends Mt{constructor(){super(...arguments),this.__shadowRootMode=null,this.__shadowRoot=null,this.__internals=null}get attributes(){return Array.from(Y(this)).map(([e,t])=>({name:e,value:t}))}get shadowRoot(){return this.__shadowRootMode==="closed"?null:this.__shadowRoot}get localName(){return this.constructor.__localName}get tagName(){return this.localName?.toUpperCase()}setAttribute(e,t){Y(this).set(e,String(t))}removeAttribute(e){Y(this).delete(e)}toggleAttribute(e,t){if(this.hasAttribute(e)){if(t===void 0||!t)return this.removeAttribute(e),!1}else return t===void 0||t?(this.setAttribute(e,""),!0):!1;return!0}hasAttribute(e){return Y(this).has(e)}attachShadow(e){let t={host:this};return this.__shadowRootMode=e.mode,e&&e.mode==="open"&&(this.__shadowRoot=t),t}attachInternals(){if(this.__internals!==null)throw new Error("Failed to execute 'attachInternals' on 'HTMLElement': ElementInternals for the specified element was already attached.");let e=new xt(this);return this.__internals=e,e}getAttribute(e){return Y(this).get(e)??null}},Rt=class extends Dt{},Ve=Rt;globalThis.litServerRoot??=Object.defineProperty(new Ve,"localName",{get(){return"lit-server-root"}});It=class{constructor(){this.__definitions=new Map,this.__reverseDefinitions=new Map,this.__pendingWhenDefineds=new Map}define(e,t){if(this.__definitions.has(e))throw new Error(`Failed to execute 'define' on 'CustomElementRegistry': the name "${e}" has already been used with this registry`);if(this.__reverseDefinitions.has(t))throw new Error(`Failed to execute 'define' on 'CustomElementRegistry': the constructor has already been used with this registry for the tag name ${this.__reverseDefinitions.get(t)}`);t.__localName=e,this.__definitions.set(e,{ctor:t,observedAttributes:t.observedAttributes??[]}),this.__reverseDefinitions.set(t,e),this.__pendingWhenDefineds.get(e)?.resolve(t),this.__pendingWhenDefineds.delete(e)}get(e){return this.__definitions.get(e)?.ctor}getName(e){return this.__reverseDefinitions.get(e)??null}upgrade(e){throw new Error("customElements.upgrade is not currently supported in SSR. Please file a bug if you need it.")}async whenDefined(e){let t=this.__definitions.get(e);if(t)return t.ctor;let i=this.__pendingWhenDefineds.get(e);return i||(i=Tt(),this.__pendingWhenDefineds.set(e,i)),i.promise}},Ut=It,Nt=new Ut,X=globalThis,Ee=X.ShadowRoot&&(X.ShadyCSS===void 0||X.ShadyCSS.nativeShadow)&&"adoptedStyleSheets"in Document.prototype&&"replace"in CSSStyleSheet.prototype,qe=Symbol(),Te=new WeakMap,Ot=class{constructor(e,t,i){if(this._$cssResult$=!0,i!==qe)throw Error("CSSResult is not constructable. Use `unsafeCSS` or `css` instead.");this.cssText=e,this.t=t}get styleSheet(){let e=this.o,t=this.t;if(Ee&&e===void 0){let i=t!==void 0&&t.length===1;i&&(e=Te.get(t)),e===void 0&&((this.o=e=new CSSStyleSheet).replaceSync(this.cssText),i&&Te.set(t,e))}return e}toString(){return this.cssText}},Ye=e=>new Ot(typeof e=="string"?e:e+"",void 0,qe),zt=(e,t)=>{if(Ee)e.adoptedStyleSheets=t.map(i=>i instanceof CSSStyleSheet?i:i.styleSheet);else for(let i of t){let n=document.createElement("style"),r=X.litNonce;r!==void 0&&n.setAttribute("nonce",r),n.textContent=i.cssText,e.appendChild(n)}},Ie=Ee||X.CSSStyleSheet===void 0?e=>e:e=>e instanceof CSSStyleSheet?(t=>{let i="";for(let n of t.cssRules)i+=n.cssText;return Ye(i)})(e):e,{is:Ft,defineProperty:Ht,getOwnPropertyDescriptor:Wt,getOwnPropertyNames:Bt,getOwnPropertySymbols:Kt,getPrototypeOf:jt}=Object,re=globalThis;re.customElements??=Nt;Ue=re.trustedTypes,Gt=Ue?Ue.emptyScript:"",Vt=re.reactiveElementPolyfillSupport,Q=(e,t)=>e,ye={toAttribute(e,t){switch(t){case Boolean:e=e?Gt:null;break;case Object:case Array:e=e==null?e:JSON.stringify(e)}return e},fromAttribute(e,t){let i=e;switch(t){case Boolean:i=e!==null;break;case Number:i=e===null?null:Number(e);break;case Object:case Array:try{i=JSON.parse(e)}catch{i=null}}return i}},Je=(e,t)=>!Ft(e,t),Ne={attribute:!0,type:String,converter:ye,reflect:!1,useDefault:!1,hasChanged:Je};Symbol.metadata??=Symbol("metadata"),re.litPropertyMetadata??=new WeakMap;B=class extends(globalThis.HTMLElement??Ve){static addInitializer(e){this._$Ei(),(this.l??=[]).push(e)}static get observedAttributes(){return this.finalize(),this._$Eh&&[...this._$Eh.keys()]}static createProperty(e,t=Ne){if(t.state&&(t.attribute=!1),this._$Ei(),this.prototype.hasOwnProperty(e)&&((t=Object.create(t)).wrapped=!0),this.elementProperties.set(e,t),!t.noAccessor){let i=Symbol(),n=this.getPropertyDescriptor(e,i,t);n!==void 0&&Ht(this.prototype,e,n)}}static getPropertyDescriptor(e,t,i){let{get:n,set:r}=Wt(this.prototype,e)??{get(){return this[t]},set(s){this[t]=s}};return{get:n,set(s){let l=n?.call(this);r?.call(this,s),this.requestUpdate(e,l,i)},configurable:!0,enumerable:!0}}static getPropertyOptions(e){return this.elementProperties.get(e)??Ne}static _$Ei(){if(this.hasOwnProperty(Q("elementProperties")))return;let e=jt(this);e.finalize(),e.l!==void 0&&(this.l=[...e.l]),this.elementProperties=new Map(e.elementProperties)}static finalize(){if(this.hasOwnProperty(Q("finalized")))return;if(this.finalized=!0,this._$Ei(),this.hasOwnProperty(Q("properties"))){let t=this.properties,i=[...Bt(t),...Kt(t)];for(let n of i)this.createProperty(n,t[n])}let e=this[Symbol.metadata];if(e!==null){let t=litPropertyMetadata.get(e);if(t!==void 0)for(let[i,n]of t)this.elementProperties.set(i,n)}this._$Eh=new Map;for(let[t,i]of this.elementProperties){let n=this._$Eu(t,i);n!==void 0&&this._$Eh.set(n,t)}this.elementStyles=this.finalizeStyles(this.styles)}static finalizeStyles(e){let t=[];if(Array.isArray(e)){let i=new Set(e.flat(1/0).reverse());for(let n of i)t.unshift(Ie(n))}else e!==void 0&&t.push(Ie(e));return t}static _$Eu(e,t){let i=t.attribute;return i===!1?void 0:typeof i=="string"?i:typeof e=="string"?e.toLowerCase():void 0}constructor(){super(),this._$Ep=void 0,this.isUpdatePending=!1,this.hasUpdated=!1,this._$Em=null,this._$Ev()}_$Ev(){this._$ES=new Promise(e=>this.enableUpdating=e),this._$AL=new Map,this._$E_(),this.requestUpdate(),this.constructor.l?.forEach(e=>e(this))}addController(e){(this._$EO??=new Set).add(e),this.renderRoot!==void 0&&this.isConnected&&e.hostConnected?.()}removeController(e){this._$EO?.delete(e)}_$E_(){let e=new Map,t=this.constructor.elementProperties;for(let i of t.keys())this.hasOwnProperty(i)&&(e.set(i,this[i]),delete this[i]);e.size>0&&(this._$Ep=e)}createRenderRoot(){let e=this.shadowRoot??this.attachShadow(this.constructor.shadowRootOptions);return zt(e,this.constructor.elementStyles),e}connectedCallback(){this.renderRoot??=this.createRenderRoot(),this.enableUpdating(!0),this._$EO?.forEach(e=>e.hostConnected?.())}enableUpdating(e){}disconnectedCallback(){this._$EO?.forEach(e=>e.hostDisconnected?.())}attributeChangedCallback(e,t,i){this._$AK(e,i)}_$ET(e,t){let i=this.constructor.elementProperties.get(e),n=this.constructor._$Eu(e,i);if(n!==void 0&&i.reflect===!0){let r=(i.converter?.toAttribute!==void 0?i.converter:ye).toAttribute(t,i.type);this._$Em=e,r==null?this.removeAttribute(n):this.setAttribute(n,r),this._$Em=null}}_$AK(e,t){let i=this.constructor,n=i._$Eh.get(e);if(n!==void 0&&this._$Em!==n){let r=i.getPropertyOptions(n),s=typeof r.converter=="function"?{fromAttribute:r.converter}:r.converter?.fromAttribute!==void 0?r.converter:ye;this._$Em=n;let l=s.fromAttribute(t,r.type);this[n]=l??this._$Ej?.get(n)??l,this._$Em=null}}requestUpdate(e,t,i,n=!1,r){if(e!==void 0){let s=this.constructor;if(n===!1&&(r=this[e]),i??=s.getPropertyOptions(e),!((i.hasChanged??Je)(r,t)||i.useDefault&&i.reflect&&r===this._$Ej?.get(e)&&!this.hasAttribute(s._$Eu(e,i))))return;this.C(e,t,i)}this.isUpdatePending===!1&&(this._$ES=this._$EP())}C(e,t,{useDefault:i,reflect:n,wrapped:r},s){i&&!(this._$Ej??=new Map).has(e)&&(this._$Ej.set(e,s??t??this[e]),r!==!0||s!==void 0)||(this._$AL.has(e)||(this.hasUpdated||i||(t=void 0),this._$AL.set(e,t)),n===!0&&this._$Em!==e&&(this._$Eq??=new Set).add(e))}async _$EP(){this.isUpdatePending=!0;try{await this._$ES}catch(t){Promise.reject(t)}let e=this.scheduleUpdate();return e!=null&&await e,!this.isUpdatePending}scheduleUpdate(){return this.performUpdate()}performUpdate(){if(!this.isUpdatePending)return;if(!this.hasUpdated){if(this.renderRoot??=this.createRenderRoot(),this._$Ep){for(let[n,r]of this._$Ep)this[n]=r;this._$Ep=void 0}let i=this.constructor.elementProperties;if(i.size>0)for(let[n,r]of i){let{wrapped:s}=r,l=this[n];s!==!0||this._$AL.has(n)||l===void 0||this.C(n,void 0,r,l)}}let e=!1,t=this._$AL;try{e=this.shouldUpdate(t),e?(this.willUpdate(t),this._$EO?.forEach(i=>i.hostUpdate?.()),this.update(t)):this._$EM()}catch(i){throw e=!1,this._$EM(),i}e&&this._$AE(t)}willUpdate(e){}_$AE(e){this._$EO?.forEach(t=>t.hostUpdated?.()),this.hasUpdated||(this.hasUpdated=!0,this.firstUpdated(e)),this.updated(e)}_$EM(){this._$AL=new Map,this.isUpdatePending=!1}get updateComplete(){return this.getUpdateComplete()}getUpdateComplete(){return this._$ES}shouldUpdate(e){return!0}update(e){this._$Eq&&=this._$Eq.forEach(t=>this._$ET(t,this[t])),this._$EM()}updated(e){}firstUpdated(e){}};B.elementStyles=[],B.shadowRootOptions={mode:"open"},B[Q("elementProperties")]=new Map,B[Q("finalized")]=new Map,Vt?.({ReactiveElement:B}),(re.reactiveElementVersions??=[]).push("2.1.2");ue=globalThis,Oe=e=>e,he=ue.trustedTypes,ze=he?he.createPolicy("lit-html",{createHTML:e=>e}):void 0,Ze="$lit$",U=`lit$${Math.random().toFixed(9).slice(2)}$`,Xe="?"+U,qt=`<${Xe}>`,F=ue.document===void 0?{createTreeWalker:()=>({})}:document,ie=()=>F.createComment(""),ne=e=>e===null||typeof e!="object"&&typeof e!="function",Se=Array.isArray,Yt=e=>Se(e)||typeof e?.[Symbol.iterator]=="function",ge=`[ 	
\f\r]`,J=/<(?:(!--|\/[^a-zA-Z])|(\/?[a-zA-Z][^>\s]*)|(\/?$))/g,Fe=/-->/g,He=/>/g,O=RegExp(`>|${ge}(?:([^\\s"'>=/]+)(${ge}*=${ge}*(?:[^ 	
\f\r"'\`<>=]|("|')|))|$)`,"g"),We=/'/g,Be=/"/g,Qe=/^(?:script|style|textarea|title)$/i,Jt=e=>(t,...i)=>({_$litType$:e,strings:t,values:i}),D=Jt(1),K=Symbol.for("lit-noChange"),E=Symbol.for("lit-nothing"),Ke=new WeakMap,z=F.createTreeWalker(F,129);Zt=(e,t)=>{let i=e.length-1,n=[],r,s=t===2?"<svg>":t===3?"<math>":"",l=J;for(let a=0;a<i;a++){let u=e[a],P,_,f=-1,S=0;for(;S<u.length&&(l.lastIndex=S,_=l.exec(u),_!==null);)S=l.lastIndex,l===J?_[1]==="!--"?l=Fe:_[1]!==void 0?l=He:_[2]!==void 0?(Qe.test(_[2])&&(r=RegExp("</"+_[2],"g")),l=O):_[3]!==void 0&&(l=O):l===O?_[0]===">"?(l=r??J,f=-1):_[1]===void 0?f=-2:(f=l.lastIndex-_[2].length,P=_[1],l=_[3]===void 0?O:_[3]==='"'?Be:We):l===Be||l===We?l=O:l===Fe||l===He?l=J:(l=O,r=void 0);let $=l===O&&e[a+1].startsWith("/>")?" ":"";s+=l===J?u+qt:f>=0?(n.push(P),u.slice(0,f)+Ze+u.slice(f)+U+$):u+U+(f===-2?a:$)}return[et(e,s+(e[i]||"<?>")+(t===2?"</svg>":t===3?"</math>":"")),n]},_e=class tt{constructor({strings:t,_$litType$:i},n){let r;this.parts=[];let s=0,l=0,a=t.length-1,u=this.parts,[P,_]=Zt(t,i);if(this.el=tt.createElement(P,n),z.currentNode=this.el.content,i===2||i===3){let f=this.el.content.firstChild;f.replaceWith(...f.childNodes)}for(;(r=z.nextNode())!==null&&u.length<a;){if(r.nodeType===1){if(r.hasAttributes())for(let f of r.getAttributeNames())if(f.endsWith(Ze)){let S=_[l++],$=r.getAttribute(f).split(U),C=/([.?@])?(.*)/.exec(S);u.push({type:1,index:s,name:C[2],strings:$,ctor:C[1]==="."?Qt:C[1]==="?"?ei:C[1]==="@"?ti:pe}),r.removeAttribute(f)}else f.startsWith(U)&&(u.push({type:6,index:s}),r.removeAttribute(f));if(Qe.test(r.tagName)){let f=r.textContent.split(U),S=f.length-1;if(S>0){r.textContent=he?he.emptyScript:"";for(let $=0;$<S;$++)r.append(f[$],ie()),z.nextNode(),u.push({type:2,index:++s});r.append(f[S],ie())}}}else if(r.nodeType===8)if(r.data===Xe)u.push({type:2,index:s});else{let f=-1;for(;(f=r.data.indexOf(U,f+1))!==-1;)u.push({type:7,index:s}),f+=U.length-1}s++}}static createElement(t,i){let n=F.createElement("template");return n.innerHTML=t,n}};Xt=class{constructor(e,t){this._$AV=[],this._$AN=void 0,this._$AD=e,this._$AM=t}get parentNode(){return this._$AM.parentNode}get _$AU(){return this._$AM._$AU}u(e){let{el:{content:t},parts:i}=this._$AD,n=(e?.creationScope??F).importNode(t,!0);z.currentNode=n;let r=z.nextNode(),s=0,l=0,a=i[0];for(;a!==void 0;){if(s===a.index){let u;a.type===2?u=new $e(r,r.nextSibling,this,e):a.type===1?u=new a.ctor(r,a.name,a.strings,this,e):a.type===6&&(u=new ii(r,this,e)),this._$AV.push(u),a=i[++l]}s!==a?.index&&(r=z.nextNode(),s++)}return z.currentNode=F,n}p(e){let t=0;for(let i of this._$AV)i!==void 0&&(i.strings!==void 0?(i._$AI(e,i,t),t+=i.strings.length-2):i._$AI(e[t])),t++}},$e=class it{get _$AU(){return this._$AM?._$AU??this._$Cv}constructor(t,i,n,r){this.type=2,this._$AH=E,this._$AN=void 0,this._$AA=t,this._$AB=i,this._$AM=n,this.options=r,this._$Cv=r?.isConnected??!0}get parentNode(){let t=this._$AA.parentNode,i=this._$AM;return i!==void 0&&t?.nodeType===11&&(t=i.parentNode),t}get startNode(){return this._$AA}get endNode(){return this._$AB}_$AI(t,i=this){t=j(this,t,i),ne(t)?t===E||t==null||t===""?(this._$AH!==E&&this._$AR(),this._$AH=E):t!==this._$AH&&t!==K&&this._(t):t._$litType$!==void 0?this.$(t):t.nodeType!==void 0?this.T(t):Yt(t)?this.k(t):this._(t)}O(t){return this._$AA.parentNode.insertBefore(t,this._$AB)}T(t){this._$AH!==t&&(this._$AR(),this._$AH=this.O(t))}_(t){this._$AH!==E&&ne(this._$AH)?this._$AA.nextSibling.data=t:this.T(F.createTextNode(t)),this._$AH=t}$(t){let{values:i,_$litType$:n}=t,r=typeof n=="number"?this._$AC(t):(n.el===void 0&&(n.el=_e.createElement(et(n.h,n.h[0]),this.options)),n);if(this._$AH?._$AD===r)this._$AH.p(i);else{let s=new Xt(r,this),l=s.u(this.options);s.p(i),this.T(l),this._$AH=s}}_$AC(t){let i=Ke.get(t.strings);return i===void 0&&Ke.set(t.strings,i=new _e(t)),i}k(t){Se(this._$AH)||(this._$AH=[],this._$AR());let i=this._$AH,n,r=0;for(let s of t)r===i.length?i.push(n=new it(this.O(ie()),this.O(ie()),this,this.options)):n=i[r],n._$AI(s),r++;r<i.length&&(this._$AR(n&&n._$AB.nextSibling,r),i.length=r)}_$AR(t=this._$AA.nextSibling,i){for(this._$AP?.(!1,!0,i);t!==this._$AB;){let n=Oe(t).nextSibling;Oe(t).remove(),t=n}}setConnected(t){this._$AM===void 0&&(this._$Cv=t,this._$AP?.(t))}},pe=class{get tagName(){return this.element.tagName}get _$AU(){return this._$AM._$AU}constructor(e,t,i,n,r){this.type=1,this._$AH=E,this._$AN=void 0,this.element=e,this.name=t,this._$AM=n,this.options=r,i.length>2||i[0]!==""||i[1]!==""?(this._$AH=Array(i.length-1).fill(new String),this.strings=i):this._$AH=E}_$AI(e,t=this,i,n){let r=this.strings,s=!1;if(r===void 0)e=j(this,e,t,0),s=!ne(e)||e!==this._$AH&&e!==K,s&&(this._$AH=e);else{let l=e,a,u;for(e=r[0],a=0;a<r.length-1;a++)u=j(this,l[i+a],t,a),u===K&&(u=this._$AH[a]),s||=!ne(u)||u!==this._$AH[a],u===E?e=E:e!==E&&(e+=(u??"")+r[a+1]),this._$AH[a]=u}s&&!n&&this.j(e)}j(e){e===E?this.element.removeAttribute(this.name):this.element.setAttribute(this.name,e??"")}},Qt=class extends pe{constructor(){super(...arguments),this.type=3}j(e){this.element[this.name]=e===E?void 0:e}},ei=class extends pe{constructor(){super(...arguments),this.type=4}j(e){this.element.toggleAttribute(this.name,!!e&&e!==E)}},ti=class extends pe{constructor(e,t,i,n,r){super(e,t,i,n,r),this.type=5}_$AI(e,t=this){if((e=j(this,e,t,0)??E)===K)return;let i=this._$AH,n=e===E&&i!==E||e.capture!==i.capture||e.once!==i.once||e.passive!==i.passive,r=e!==E&&(i===E||n);n&&this.element.removeEventListener(this.name,this,i),r&&this.element.addEventListener(this.name,this,e),this._$AH=e}handleEvent(e){typeof this._$AH=="function"?this._$AH.call(this.options?.host??this.element,e):this._$AH.handleEvent(e)}},ii=class{constructor(e,t,i){this.element=e,this.type=6,this._$AN=void 0,this._$AM=t,this.options=i}get _$AU(){return this._$AM._$AU}_$AI(e){j(this,e)}},ni=ue.litHtmlPolyfillSupport;ni?.(_e,$e),(ue.litHtmlVersions??=[]).push("3.3.2");ri=(e,t,i)=>{let n=i?.renderBefore??t,r=n._$litPart$;if(r===void 0){let s=i?.renderBefore??null;n._$litPart$=r=new $e(t.insertBefore(ie(),s),s,void 0,i??{})}return r._$AI(e),r},we=globalThis,ee=class extends B{constructor(){super(...arguments),this.renderOptions={host:this},this._$Do=void 0}createRenderRoot(){let e=super.createRenderRoot();return this.renderOptions.renderBefore??=e.firstChild,e}update(e){let t=this.render();this.hasUpdated||(this.renderOptions.isConnected=this.isConnected),super.update(e),this._$Do=ri(t,this.renderRoot,this.renderOptions)}connectedCallback(){super.connectedCallback(),this._$Do?.setConnected(!0)}disconnectedCallback(){super.disconnectedCallback(),this._$Do?.setConnected(!1)}render(){return K}};ee._$litElement$=!0,ee.finalized=!0,we.litElementHydrateSupport?.({LitElement:ee});si=we.litElementPolyfillSupport;si?.({LitElement:ee});(we.litElementVersions??=[]).push("4.2.2");ai=e=>e.strings===void 0,oi={CHILD:2},li=e=>(...t)=>({_$litDirective$:e,values:t}),hi=class{constructor(e){}get _$AU(){return this._$AM._$AU}_$AT(e,t,i){this._$Ct=e,this._$AM=t,this._$Ci=i}_$AS(e,t){return this.update(e,t)}update(e,t){return this.render(...t)}},te=(e,t)=>{let i=e._$AN;if(i===void 0)return!1;for(let n of i)n._$AO?.(t,!1),te(n,t);return!0},de=e=>{let t,i;do{if((t=e._$AM)===void 0)break;i=t._$AN,i.delete(e),e=t}while(i?.size===0)},nt=e=>{for(let t;t=e._$AM;e=t){let i=t._$AN;if(i===void 0)t._$AN=i=new Set;else if(i.has(e))break;i.add(e),pi(t)}};pi=e=>{e.type==oi.CHILD&&(e._$AP??=ui,e._$AQ??=di)},ci=class extends hi{constructor(){super(...arguments),this._$AN=void 0}_$AT(e,t,i){super._$AT(e,t,i),nt(this),this.isConnected=e._$AU}_$AO(e,t=!0){e!==this.isConnected&&(this.isConnected=e,e?this.reconnected?.():this.disconnected?.()),t&&(te(this,e),de(this))}setValue(e){if(ai(this._$Ct))this._$Ct._$AI(e,this);else{let t=[...this._$Ct._$AH];t[this._$Ci]=e,this._$Ct._$AI(t,this,0)}}disconnected(){}reconnected(){}},fi=()=>new gi,gi=class{},me=new WeakMap,je=li(class extends ci{render(e){return E}update(e,[t]){let i=t!==this.G;return i&&this.G!==void 0&&this.rt(void 0),(i||this.lt!==this.ct)&&(this.G=t,this.ht=e.options?.host,this.rt(this.ct=e.element)),E}rt(e){if(this.isConnected||(e=void 0),typeof this.G=="function"){let t=this.ht??globalThis,i=me.get(t);i===void 0&&(i=new WeakMap,me.set(t,i)),i.get(this.G)!==void 0&&this.G.call(this.ht,void 0),i.set(this.G,e),e!==void 0&&this.G.call(this.ht,e)}else this.G.value=e}get lt(){return typeof this.G=="function"?me.get(this.ht??globalThis)?.get(this.G):this.G?.value}disconnected(){this.lt===this.ct&&this.rt(void 0)}reconnected(){this.rt(this.ct)}}),rt=new Set(["top","bottom","left","right"]);Ei=`/**\r
 * \u9ED8\u8BA4\u6837\u5F0F\uFF08\u65E0\u524D\u7F00\u6846\u67B6\uFF09\uFF1B\u4E0E \`defaultPinyinPopupClassNames\` / \u8F93\u5165\u6846\u9ED8\u8BA4 class \u5BF9\u5E94\u3002\r
 * \u53D1\u5E03\u65F6\u590D\u5236\u5230 \`dist/pinyin-ime.css\`\u3002\r
 * \u652F\u6301 CSS \u53D8\u91CF\u8986\u76D6\uFF1A--pinyin-ime-border-color\u3001--pinyin-ime-focus-border \u7B49\u3002\r
 */\r
\r
:host {\r
  --pinyin-ime-border-color: #d4d4d8;\r
  --pinyin-ime-focus-border: #3b82f6;\r
  --pinyin-ime-focus-shadow: rgba(59, 130, 246, 0.25);\r
  --pinyin-ime-popup-bg: #fff;\r
  --pinyin-ime-popup-border: #e4e4e7;\r
  --pinyin-ime-cursor-color: #2563eb;\r
  --pinyin-ime-hover-bg: #f4f4f5;\r
  --pinyin-ime-active-bg: #e0ecff;\r
  --pinyin-ime-text-color: #18181b;\r
  --pinyin-ime-muted-color: #71717a;\r
  --pinyin-ime-selection-bg: #bfdbfe;\r
  --pinyin-ime-mode-badge-color: #71717a;\r
}\r
\r
.pinyin-ime-field-wrap {\r
  position: relative;\r
  width: 100%;\r
}\r
\r
.pinyin-ime-mode-badge {\r
  position: absolute;\r
  bottom: 0.5rem;\r
  right: 0.5rem;\r
  line-height: 1;\r
  font-size: 0.65rem;\r
  font-weight: 700;\r
  color: var(--pinyin-ime-mode-badge-color);\r
  pointer-events: none;\r
  user-select: none;\r
}\r
\r
.pinyin-ime-input,\r
.pinyin-ime-textarea {\r
  box-sizing: border-box;\r
  width: 100%;\r
  border: 1px solid var(--pinyin-ime-border-color);\r
  border-radius: 0.375rem;\r
  background: var(--pinyin-ime-popup-bg);\r
  color: var(--pinyin-ime-text-color);\r
  font-size: 0.875rem;\r
  line-height: 1.25rem;\r
  padding: 0.5rem 0.75rem;\r
  outline: none;\r
  transition: box-shadow 0.15s ease, border-color 0.15s ease;\r
}\r
\r
.pinyin-ime-field--with-mode-badge {\r
  padding-right: 2rem;\r
  padding-bottom: 1rem;\r
}\r
\r
.pinyin-ime-textarea {\r
  min-height: 5rem;\r
  resize: vertical;\r
}\r
\r
.pinyin-ime-input::placeholder,\r
.pinyin-ime-textarea::placeholder {\r
  color: var(--pinyin-ime-muted-color);\r
}\r
\r
.pinyin-ime-input:focus-visible,\r
.pinyin-ime-textarea:focus-visible {\r
  border-color: var(--pinyin-ime-focus-border);\r
  box-shadow: 0 0 0 2px var(--pinyin-ime-focus-shadow);\r
}\r
\r
.pinyin-ime-input:disabled,\r
.pinyin-ime-textarea:disabled {\r
  opacity: 0.5;\r
  cursor: not-allowed;\r
}\r
\r
.pinyin-ime-popup {\r
  position: fixed;\r
  z-index: 9999;\r
  display: flex;\r
  flex-direction: column;\r
  min-width: 8rem;\r
  border-radius: 0.375rem;\r
  border: 1px solid var(--pinyin-ime-popup-border);\r
  background: var(--pinyin-ime-popup-bg);\r
  color: var(--pinyin-ime-text-color);\r
  font-size: 0.75rem;\r
  line-height: 1rem;\r
  box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);\r
  padding: 2px;\r
}\r
\r
.pinyin-ime-pinyin-bar {\r
  flex-shrink: 0;\r
  margin-bottom: 2px;\r
  border-bottom: 1px solid var(--pinyin-ime-popup-border);\r
  background: var(--pinyin-ime-hover-bg);\r
  padding: 2px 4px;\r
  font-family: ui-monospace, monospace;\r
  font-size: 10px;\r
}\r
\r
.pinyin-ime-cursor {\r
  display: inline-block;\r
  height: 0.75rem;\r
  width: 1px;\r
  margin: 0 1px;\r
  vertical-align: middle;\r
  background: var(--pinyin-ime-cursor-color);\r
  animation: pinyin-ime-caret-blink 1s step-end infinite;\r
}\r
\r
.pinyin-ime-pinyin-selection {\r
  border-radius: 2px;\r
  background: var(--pinyin-ime-selection-bg);\r
}\r
\r
@keyframes pinyin-ime-caret-blink {\r
  50% {\r
    opacity: 0;\r
  }\r
}\r
\r
.pinyin-ime-candidate-row {\r
  display: flex;\r
  flex-shrink: 0;\r
  align-items: center;\r
  padding: 4px;\r
  cursor: pointer;\r
  border-radius: 2px;\r
}\r
\r
.pinyin-ime-candidate-row:hover {\r
  background: var(--pinyin-ime-hover-bg);\r
}\r
\r
.pinyin-ime-candidate-row--active {\r
  background: var(--pinyin-ime-active-bg);\r
}\r
\r
.pinyin-ime-candidate-index {\r
  margin-right: 4px;\r
  width: 1rem;\r
  flex-shrink: 0;\r
  font-size: 0.75rem;\r
  font-weight: 600;\r
  color: var(--pinyin-ime-muted-color);\r
}\r
\r
.pinyin-ime-candidate-text {\r
  font-size: 11px;\r
}\r
\r
.pinyin-ime-empty,\r
.pinyin-ime-loading {\r
  padding: 4px;\r
  font-size: 10px;\r
  font-style: italic;\r
  color: var(--pinyin-ime-muted-color);\r
}\r
\r
.pinyin-ime-footer {\r
  margin-top: 2px;\r
  display: flex;\r
  flex-shrink: 0;\r
  align-items: center;\r
  justify-content: space-between;\r
  border-top: 1px solid var(--pinyin-ime-popup-border);\r
  padding: 4px;\r
  font-size: 10px;\r
  color: var(--pinyin-ime-muted-color);\r
  user-select: none;\r
}\r
\r
.pinyin-ime-candidate-list {\r
  display: flex;\r
  flex-direction: column;\r
  flex-shrink: 0;\r
}\r
\r
.pinyin-ime-footer-nav {\r
  display: flex;\r
  gap: 0.5rem;\r
}\r
\r
.pinyin-ime-page-link {\r
  cursor: pointer;\r
}\r
\r
.pinyin-ime-page-link:hover {\r
  color: var(--pinyin-ime-text-color);\r
}\r
\r
.pinyin-ime-page-link--disabled {\r
  cursor: default;\r
  opacity: 0.5;\r
}\r
`,Si=null;wi=new Set(["value","editor-type","page-size","enabled","class","dictionary-load","popup-position"]),Ai=class extends ee{static styles=[Ye(Ei)];static properties={value:{type:String,converter:{fromAttribute(e){return e??""}}},editorType:{type:String,attribute:"editor-type",converter:{fromAttribute(e){return vi(e)}}},pageSize:{type:Number,attribute:"page-size",converter:{fromAttribute(e){return bi(e)}}},enabled:{type:Boolean,converter:{fromAttribute(e){return mi(e)},toAttribute(e){return e?null:"false"}},reflect:!0},popupPosition:{type:String,attribute:"popup-position",converter:{fromAttribute(e){return yi(e)},toAttribute(e){return _i(e)}}},getDictionary:{attribute:!1}};inputRef=fi();_controller=null;_unsub=null;_cleanupNativeListeners=null;_customEngine=null;_dictionaryState="idle";_dictionaryLoadSeq=0;_position=null;_idleCallbackHandle=null;_idleCallbackIsRic=!1;_deferredFocusCleanup=null;_onWinResize=()=>{this._syncPosition(),this.requestUpdate()};constructor(){super(),this.value="",this.editorType="input",this.enabled=!0,this.pageSize=5,this.popupPosition="top"}focus(e){let t=this.inputRef.value;if(t){t.focus(e);return}super.focus(e)}blur(){let e=this.inputRef.value;if(e){e.blur();return}super.blur()}_resolvedEngine(){return this._customEngine}_syncPosition(){let e=this.inputRef.value,t=this._controller?.getSnapshot();if(!e||!t?.hasActiveComposition){this._position=null;return}let i=e.getBoundingClientRect();this._position={top:i.top,left:i.left,width:i.width,height:i.height}}_popupStyle(e){return this.popupPosition==="bottom"?`top: ${e.top+e.height+2}px; left: ${e.left}px; width: ${e.width}px;`:this.popupPosition==="left"?`top: ${e.top}px; left: ${e.left-2}px; width: ${e.width}px; transform: translateX(-100%);`:this.popupPosition==="right"?`top: ${e.top}px; left: ${e.left+e.width+2}px; width: ${e.width}px;`:`top: ${e.top}px; left: ${e.left}px; width: ${e.width}px; transform: translateY(-100%) translateY(-2px);`}_getPassThroughAttributes(){let e={};for(let t=0;t<this.attributes.length;t++){let i=this.attributes[t];wi.has(i.name)||(e[i.name]=i.value)}return e}_importDefaultGoogleDict(){return $i()}_cancelDeferredDictionaryWaiters(){this._idleCallbackHandle!==null&&(this._idleCallbackIsRic&&typeof cancelIdleCallback=="function"?cancelIdleCallback(this._idleCallbackHandle):clearTimeout(this._idleCallbackHandle),this._idleCallbackHandle=null),this._deferredFocusCleanup?.(),this._deferredFocusCleanup=null}_scheduleDeferredIdleCallback(){if(this._dictionaryState==="loading"||this._dictionaryState==="ready"){W("scheduleDeferredIdle skipped",{state:this._dictionaryState});return}if(this._idleCallbackHandle!==null)return;let e=globalThis.requestIdleCallback;typeof e=="function"?(this._idleCallbackIsRic=!0,this._idleCallbackHandle=e.call(globalThis,()=>{this._idleCallbackHandle=null,this._tryKickoffDeferredDictionaryLoad("idle")},{timeout:2e3}),W("scheduled requestIdleCallback (unified-defer)",{timeoutMs:2e3})):(this._idleCallbackIsRic=!1,this._idleCallbackHandle=window.setTimeout(()=>{this._idleCallbackHandle=null,this._tryKickoffDeferredDictionaryLoad("idle")},0),W("scheduled setTimeout(0) fallback (unified-defer)"))}_tryKickoffDeferredDictionaryLoad(e){this.isConnected&&this._dictionaryState!=="loading"&&this._dictionaryState!=="ready"&&(W("deferred kickoff \u2192 _loadDictionary",{source:e,stateBefore:this._dictionaryState}),this._cancelDeferredDictionaryWaiters(),this._loadDictionary(`deferred:${e}`))}_attachDeferredFocusKickoff(e){if(this._dictionaryState==="ready")return;this._deferredFocusCleanup?.();let t=()=>{this._tryKickoffDeferredDictionaryLoad("focusin")};e.addEventListener("focusin",t,!0),this._deferredFocusCleanup=()=>{e.removeEventListener("focusin",t,!0)}}_loadDictionary(e){let t=++this._dictionaryLoadSeq;this._dictionaryState="loading",this._customEngine=null,(typeof this.getDictionary=="function"?Promise.resolve(this.getDictionary()):this._importDefaultGoogleDict()).then(n=>{if(t!==this._dictionaryLoadSeq)return;let r=ve(n);this._customEngine=r,yt(r),this._dictionaryState="ready",W("_loadDictionary ok",{trigger:e,requestSeq:t,dictKeyCount:Object.keys(n).length})}).catch(()=>{t===this._dictionaryLoadSeq&&(this._customEngine=null,this._dictionaryState="error",W("_loadDictionary error",{trigger:e,requestSeq:t}))}).finally(()=>{t===this._dictionaryLoadSeq&&(this._controller?.setOptions({getEngine:()=>this._resolvedEngine()}),this.requestUpdate())})}connectedCallback(){super.connectedCallback(),window.addEventListener("resize",this._onWinResize),window.addEventListener("scroll",this._onWinResize,!0),queueMicrotask(()=>{this.isConnected&&this._scheduleDeferredIdleCallback()})}disconnectedCallback(){super.disconnectedCallback(),this._cancelDeferredDictionaryWaiters(),this._cleanupNativeListeners?.(),this._cleanupNativeListeners=null,this._unsub?.(),this._unsub=null,this._controller=null,window.removeEventListener("resize",this._onWinResize),window.removeEventListener("scroll",this._onWinResize,!0)}willUpdate(e){e.has("getDictionary")&&(this._cancelDeferredDictionaryWaiters(),this._loadDictionary("property:getDictionary"))}firstUpdated(){let e=this.inputRef.value;e&&(this._controller=new Pt({getValue:()=>this.value,onValueChange:t=>this._onValueChange(t),getElement:()=>this.inputRef.value??null,getEngine:()=>this._resolvedEngine(),enabled:this.enabled,pageSize:this.pageSize}),this._unsub=this._controller.subscribe(()=>{this._syncPosition(),queueMicrotask(()=>this.requestUpdate())}),queueMicrotask(()=>this.requestUpdate()),this._cleanupNativeListeners=this._bindNativeListeners(e),this._dictionaryState!=="ready"&&this._attachDeferredFocusKickoff(e))}_bindNativeListeners(e){let t=a=>{this._controller?.handleBeforeInput(a)},i=a=>{this._controller?.handleKeyDown(a)},n=a=>{this._controller?.handleKeyUp(a)},r=a=>{this._forwardFocusEvent(a)},s=a=>{this._forwardSimpleEvent(a,"select",!1)},l=a=>{this._forwardSimpleEvent(a,"invalid",!0)};return e.addEventListener("beforeinput",t,!0),e.addEventListener("keydown",i,!0),e.addEventListener("keyup",n,!0),e.addEventListener("focus",r,!0),e.addEventListener("blur",r,!0),e.addEventListener("focusin",r,!0),e.addEventListener("focusout",r,!0),e.addEventListener("select",s,!0),e.addEventListener("invalid",l,!0),()=>{e.removeEventListener("beforeinput",t,!0),e.removeEventListener("keydown",i,!0),e.removeEventListener("keyup",n,!0),e.removeEventListener("focus",r,!0),e.removeEventListener("blur",r,!0),e.removeEventListener("focusin",r,!0),e.removeEventListener("focusout",r,!0),e.removeEventListener("select",s,!0),e.removeEventListener("invalid",l,!0)}}_forwardFocusEvent(e){if(e.target!==this.inputRef.value)return;(e.type==="blur"||e.type==="focusout")&&this._controller?.resetShiftGestureState();let t=new FocusEvent(e.type,{bubbles:!0,composed:!0,cancelable:e.cancelable,relatedTarget:e.relatedTarget});!this.dispatchEvent(t)&&e.cancelable&&e.preventDefault()}_forwardSimpleEvent(e,t,i){if(e.target!==this.inputRef.value)return;let n=new Event(t,{bubbles:!0,composed:!0,cancelable:i});!this.dispatchEvent(n)&&i&&e.cancelable&&e.preventDefault()}_onValueChange(e){this.value=e;let t=this.inputRef.value;t&&(t.value=e),this.dispatchEvent(new CustomEvent("change",{detail:{value:e},bubbles:!0,composed:!0}))}updated(e){(e.has("enabled")||e.has("pageSize")||e.has("value"))&&this._controller?.setOptions({getValue:()=>this.value,onValueChange:i=>this._onValueChange(i),getElement:()=>this.inputRef.value??null,getEngine:()=>this._resolvedEngine(),enabled:this.enabled,pageSize:this.pageSize});let t=this.inputRef.value;if(t){t.value!==this.value&&(t.value=this.value);let i=this._getPassThroughAttributes();for(let[n,r]of Object.entries(i))t.setAttribute(n,r)}}_onSelect(e){this._controller?.selectCandidate(e)}_onPageDelta(e){this._controller?.addPage(e)}_modeDescription(e){return e?"\u4E2D\u6587\u8F93\u5165\u6A21\u5F0F\uFF0C\u6309 Shift \u5207\u6362\u82F1\u6587":"\u82F1\u6587\u8F93\u5165\u6A21\u5F0F\uFF0C\u6309 Shift \u5207\u6362\u4E2D\u6587"}render(){let e=this._controller?.getSnapshot(),t=e?.hasActiveComposition&&this._position!=null&&e.pinyinInput.length>0,i=e?.chineseMode!==!1,n=this.enabled?this._modeDescription(i):void 0,r=this.enabled?" pinyin-ime-field--with-mode-badge":"",s=this.editorType==="textarea"?D`<textarea
            ${je(this.inputRef)}
            class=${`pinyin-ime-textarea${r}`}
            .value=${this.value}
            aria-label=${n}
            title=${n}
            @input=${this._onNativeInput}
          ></textarea>`:D`<input
            ${je(this.inputRef)}
            class=${`pinyin-ime-input${r}`}
            .value=${this.value}
            aria-label=${n}
            title=${n}
            @input=${this._onNativeInput}
          />`;return D`
      <div class="pinyin-ime-field-wrap">
        ${s}
        ${this.enabled?D`<span
              part="mode-badge"
              class="pinyin-ime-mode-badge"
              aria-hidden="true"
              >${i?"\u4E2D":"A"}</span
            >`:E}
        ${t?this._renderPopup():E}
      </div>
    `}_onNativeInput(e){let t=e.target;t.value!==this.value&&this._onValueChange(t.value)}_onPopupMouseDown(e){e.preventDefault()}_renderPopup(){let e=this._controller,t=this._position;if(!e||!t)return E;let i=this._dictionaryState==="loading",{pinyinInput:n,pinyinCursorPosition:r,pinyinSelectionStart:s,pinyinSelectionEnd:l,candidates:a,displayCandidates:u,page:P,pageSize:_,highlightedCandidateIndex:f}=e.getSnapshot(),S=Math.ceil(a.length/_)||1,$=P>0,C=(P+1)*_<a.length;return D`
      <div
        part="popup"
        class="pinyin-ime-popup"
        style=${this._popupStyle(t)}
        @mousedown=${this._onPopupMouseDown}
      >
        <div part="pinyin-bar" class="pinyin-ime-pinyin-bar">
          ${s!==l?D`${n.substring(0,s)}<span
                  part="pinyin-selection"
                  class="pinyin-ime-pinyin-selection"
                  >${n.substring(s,l)}</span
                >${n.substring(l)}`:D`${n.substring(0,r)}<span
                  part="cursor"
                  class="pinyin-ime-cursor"
                ></span
                >${n.substring(r)}`}
        </div>
        <div part="candidate-list" class="pinyin-ime-candidate-list">
          ${i?D`<div part="loading" class="pinyin-ime-loading"
                >加载中…</div
              >`:u.length>0?u.map((M,b)=>{let x=P*_+b,k=f===x;return D`
                    <div
                      part=${k?"candidate-row candidate-row-active":"candidate-row"}
                      class="pinyin-ime-candidate-row ${k?"pinyin-ime-candidate-row--active":""}"
                      role="option"
                      aria-selected=${k?"true":"false"}
                      @mousedown=${o=>{o.preventDefault(),this._onSelect(M)}}
                    >
                      <span part="candidate-index" class="pinyin-ime-candidate-index"
                        >${b+1}.</span
                      >
                      <span part="candidate-text" class="pinyin-ime-candidate-text"
                        >${M.word}</span
                      >
                    </div>
                  `}):D`<div part="empty" class="pinyin-ime-empty">无候选词</div>`}
        </div>
        ${!i&&a.length>_?D`
              <div part="footer" class="pinyin-ime-footer">
                <div class="pinyin-ime-footer-nav">
                  <span
                    class="pinyin-ime-page-link ${$?"":"pinyin-ime-page-link--disabled"}"
                    @mousedown=${M=>{M.preventDefault(),$&&this._onPageDelta(-1)}}
                    >&lt; (-)</span
                  >
                  <span
                    class="pinyin-ime-page-link ${C?"":"pinyin-ime-page-link--disabled"}"
                    @mousedown=${M=>{M.preventDefault(),C&&this._onPageDelta(1)}}
                    >(=) &gt;</span
                  >
                </div>
                <span>${P+1} / ${S}</span>
              </div>
            `:E}
      </div>
    `}};customElements.get("pinyin-ime-editor")||customElements.define("pinyin-ime-editor",Ai);});var Pi=ct(()=>{st();window.ILockPinyinEngine=ve});Pi();})();
/*! Bundled license information:

pinyin-ime/dist/index.js:
  (*! Bundled license information:
  
  @lit-labs/ssr-dom-shim/lib/element-internals.js:
  @lit-labs/ssr-dom-shim/lib/events.js:
    (**
     * @license
     * Copyright 2023 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  
  @lit-labs/ssr-dom-shim/lib/css.js:
    (**
     * @license
     * Copyright 2024 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  
  @lit-labs/ssr-dom-shim/index.js:
  @lit/reactive-element/node/css-tag.js:
    (**
     * @license
     * Copyright 2019 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  
  lit-html/node/lit-html.js:
  lit-element/lit-element.js:
  lit-html/node/directive.js:
  lit-html/node/async-directive.js:
    (**
     * @license
     * Copyright 2017 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  
  lit-html/node/is-server.js:
    (**
     * @license
     * Copyright 2022 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  
  lit-html/node/directive-helpers.js:
  lit-html/node/directives/ref.js:
    (**
     * @license
     * Copyright 2020 Google LLC
     * SPDX-License-Identifier: BSD-3-Clause
     *)
  *)
*/
