'use strict';

// Shared capture-diagnostics decisions used by main.cjs and Node tests.
// Keeping them in one tiny module prevents handler/fallback events from
// disagreeing about sourceKind, constraints or failure severity.

function captureSourceKind(selected){
  if(selected&&selected.together===true)return 'game';
  const id=selected&&typeof selected.id==='string'?selected.id:'';
  if(id.startsWith('screen:'))return 'screen';
  if(id.startsWith('window:'))return 'window';
  return 'none';
}

function captureEventSeverity(fields){
  return fields&&fields.result==='failed'?'error':'info';
}

function captureConstraintsValue(value){
  return typeof value==='string'&&/^[A-Za-z0-9_{}":,.\-\[\]\/ ]{1,240}$/.test(value)?value:'none';
}

module.exports={captureSourceKind,captureEventSeverity,captureConstraintsValue};
