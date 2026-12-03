'use strict';
// Dedicated test launcher: use an isolated scratch directory instead of the
// app's actual Windows profile. No real device, VPN or firewall configuration.
const { app }=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=fs.realpathSync(process.env.LINK_QA_SCREEN_PROFILE||'');
const parent=fs.realpathSync(os.tmpdir());
if(path.dirname(root)!==parent||!path.basename(root).startsWith('link-screen-qa-')||!fs.statSync(root).isDirectory())throw Error('Missing isolated screen test profile');
app.setPath('userData',root);
app.setPath('sessionData',root);
require('./qa-main.cjs');
