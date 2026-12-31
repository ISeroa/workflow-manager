import { contextBridge, ipcRenderer } from 'electron';
import type { Activity, LocalSettings, RunEventMessage, VerifyEventMessage, WfApi } from '../shared/types.js';

const api: WfApi = {
  openRepo: (p) => ipcRenderer.invoke('wf:openRepo', p),
  snapshot: () => ipcRenderer.invoke('wf:snapshot'),
  startPackage: (wp) => ipcRenderer.invoke('wf:startPackage', wp),
  branches: () => ipcRenderer.invoke('wf:branches'),
  switchBranch: (name) => ipcRenderer.invoke('wf:switchBranch', name),
  commitPlan: (wp) => ipcRenderer.invoke('wf:commitPlan', wp),
  start: (wp, ct, opts) => ipcRenderer.invoke('wf:start', wp, ct, opts),
  restart: (wp, ct, expected, opts) => ipcRenderer.invoke('wf:restart', wp, ct, expected, opts),
  cancelResume: (wp, ct, id) => ipcRenderer.invoke('wf:cancelResume', wp, ct, id),
  revise: (wp, ct, req) => ipcRenderer.invoke('wf:revise', wp, ct, req),
  cancel: () => ipcRenderer.invoke('wf:cancel'),
  changes: (wp, ct) => ipcRenderer.invoke('wf:changes', wp, ct),
  verify: (wp, scope) => ipcRenderer.invoke('wf:verify', wp, scope),
  cancelVerify: () => ipcRenderer.invoke('wf:cancelVerify'),
  retryCodexReview: (wp, ct) => ipcRenderer.invoke('wf:retryCodexReview', wp, ct),
  cancelCodexReview: () => ipcRenderer.invoke('wf:cancelCodexReview'),
  commit: (wp, ct, req) => ipcRenderer.invoke('wf:commit', wp, ct, req),
  fetch: () => ipcRenderer.invoke('wf:fetch'),
  push: (wp) => ipcRenderer.invoke('wf:push', wp),
  prView: (wp) => ipcRenderer.invoke('wf:prView', wp),
  pushPlan: (wp) => ipcRenderer.invoke('wf:pushPlan', wp),
  pushRewrite: (wp, expected, confirmPersonal) => ipcRenderer.invoke('wf:pushRewrite', wp, expected, confirmPersonal),
  rebasePlan: (wp, mode) => ipcRenderer.invoke('wf:rebasePlan', wp, mode),
  rebaseStart: (wp, expected, mode) => ipcRenderer.invoke('wf:rebaseStart', wp, expected, mode),
  stackStartPlan: (wp, parent) => ipcRenderer.invoke('wf:stackStartPlan', wp, parent),
  startStacked: (wp, parent, anchor) => ipcRenderer.invoke('wf:startStacked', wp, parent, anchor),
  rebaseContinue: () => ipcRenderer.invoke('wf:rebaseContinue'),
  rebaseAbort: () => ipcRenderer.invoke('wf:rebaseAbort'),
  createPr: (wp, req) => ipcRenderer.invoke('wf:createPr', wp, req),
  openExternal: (url) => ipcRenderer.invoke('wf:openExternal', url),
  doctor: () => ipcRenderer.invoke('wf:doctor'),
  settings: () => ipcRenderer.invoke('wf:settings'),
  setTheme: (theme) => ipcRenderer.invoke('wf:setTheme', theme),
  setFonts: (fonts) => ipcRenderer.invoke('wf:setFonts', fonts),
  saveSelection: (sel) => ipcRenderer.invoke('wf:saveSelection', sel),
  saveView: (view) => ipcRenderer.invoke('wf:saveView', view),
  checkPrs: () => ipcRenderer.invoke('wf:checkPrs'),
  checkGuide: (wp, step, index, checked) => ipcRenderer.invoke('wf:checkGuide', wp, step, index, checked),
  modelUsage: (model) => ipcRenderer.invoke('wf:modelUsage', model),
  pieCheck: (wp, step, index) => ipcRenderer.invoke('wf:pieCheck', wp, step, index),
  pieStart: (wp, step, index, model) => ipcRenderer.invoke('wf:pieStart', wp, step, index, model),
  pieCancel: () => ipcRenderer.invoke('wf:pieCancel'),
  pieCapture: (wp, step, index, evidence) => ipcRenderer.invoke('wf:pieCapture', wp, step, index, evidence),
  onPieChange: (cb) => {
    const h = () => cb();
    ipcRenderer.on('wf:pie-changed', h);
    return () => ipcRenderer.removeListener('wf:pie-changed', h);
  },
  copyText: (text) => ipcRenderer.invoke('wf:copyText', text),
  pickPath: (kind) => ipcRenderer.invoke('wf:pickPath', kind),
  clearPath: (kind) => ipcRenderer.invoke('wf:clearPath', kind),
  fix: (action) => ipcRenderer.invoke('wf:fix', action),
  onRunEvent: (cb) => {
    const h = (_e: unknown, msg: RunEventMessage) => cb(msg);
    ipcRenderer.on('wf:run-event', h);
    return () => ipcRenderer.removeListener('wf:run-event', h);
  },
  codexStatus: () => ipcRenderer.invoke('wf:codexStatus'),
  designList: () => ipcRenderer.invoke('wf:designList'),
  designCreate: () => ipcRenderer.invoke('wf:designCreate'),
  designOpen: (id) => ipcRenderer.invoke('wf:designOpen', id),
  designDelete: (id) => ipcRenderer.invoke('wf:designDelete', id),
  designSend: (id, text) => ipcRenderer.invoke('wf:designSend', id, text),
  designCancel: (id) => ipcRenderer.invoke('wf:designCancel', id),
  designEdit: (id, edit) => ipcRenderer.invoke('wf:designEdit', id, edit),
  designCheck: (id) => ipcRenderer.invoke('wf:designCheck', id),
  designRegister: (id, expected) => ipcRenderer.invoke('wf:designRegister', id, expected),
  onDesignChange: (cb) => {
    const h = (_e: unknown, id: string) => cb(id);
    ipcRenderer.on('wf:design-changed', h);
    return () => ipcRenderer.removeListener('wf:design-changed', h);
  },
  onResumeChange: (cb) => {
    const h = () => cb();
    ipcRenderer.on('wf:resume-changed', h);
    return () => ipcRenderer.removeListener('wf:resume-changed', h);
  },
  onVerifyEvent: (cb) => {
    const h = (_e: unknown, msg: VerifyEventMessage) => cb(msg);
    ipcRenderer.on('wf:verify-event', h);
    return () => ipcRenderer.removeListener('wf:verify-event', h);
  },
  conversation: (wp, ct) => ipcRenderer.invoke('wf:conversation', wp, ct),
  runLog: (wp, ct) => ipcRenderer.invoke('wf:runLog', wp, ct),
  openViewer: (kind, wp, ct) => ipcRenderer.invoke('wf:openViewer', kind, wp, ct),
  onSettings: (cb) => {
    const h = (_e: unknown, st: LocalSettings) => cb(st);
    ipcRenderer.on('wf:settings-changed', h);
    return () => ipcRenderer.removeListener('wf:settings-changed', h);
  },
  onActivity: (cb) => {
    const h = (_e: unknown, list: Activity[]) => cb(list);
    ipcRenderer.on('wf:activity', h);
    return () => ipcRenderer.removeListener('wf:activity', h);
  },
};

contextBridge.exposeInMainWorld('wf', api);
