'use strict';
const {dialog,nativeImage,shell}=require('electron');
const fs=require('node:fs/promises');
const {command}=require('./commands.cjs');
const {tr}=require('../native-language.cjs');

function libraryIPC(handle,current,window){
  const io={
    async pick(op,folder){
      const directory=op==='add-root'||op==='import'&&folder;
      const options=directory?{properties:['openDirectory','createDirectory']}:
        {properties:['openFile'],filters:[op==='art'?{name:tr('Изображения'),extensions:['jpg','jpeg','png','webp']}:{name:'ZIP',extensions:['zip']}]};
      const {filePaths,canceled}=await dialog.showOpenDialog(window(),options);
      return canceled?null:filePaths[0];
    },
    async art(file){
      const stat=await fs.lstat(file);
      if(!stat.isFile()||stat.size>16*1024**2)throw Error('LIBRARY_INVALID_BUILD');
      const image=nativeImage.createFromBuffer(await fs.readFile(file));
      if(image.isEmpty())throw Error('LIBRARY_INVALID_BUILD');
      const {width,height}=image.getSize();
      for(const max of [1440,1080,800,540]){
        const ratio=Math.min(1,max/Math.max(width,height));
        const jpeg=image.resize({width:Math.max(1,Math.round(width*ratio)),height:Math.max(1,Math.round(height*ratio))}).toJPEG(83);
        if(jpeg.length<=250000)return 'data:image/jpeg;base64,'+jpeg.toString('base64');
      }
      throw Error('LIBRARY_INVALID_BUILD');
    },
    async reveal(folder){if(await shell.openPath(folder))throw Error('LIBRARY_INVALID_BUILD');}
  };
  handle('library-stream',value=>{
    const lib=current();
    if(lib&&typeof value==='boolean'){lib.streaming=value;lib.reconcileLoad();}
  });
  handle('library',async raw=>{
    const lib=current();
    if(!lib||lib.closed)throw Error(tr('Профиль LINK изменился. Откройте диалог снова.'));
    try{return await lib.track(command(lib,raw,io));}
    catch(e){
      if(['LIBRARY_VERSION_CHANGED','LIBRARY_PATH_TOO_LONG','LIBRARY_BUSY','LIBRARY_DISK_FULL','LIBRARY_INVALID_BUILD','LIBRARY_TARGET_NOT_EMPTY'].includes(e.message))throw e;
      if(['BUILD_INVALID','BUILD_LIMIT'].includes(e.code))throw e;
      if(e.code==='ENAMETOOLONG'||e.code==='ENOENT'&&e.syscall?.startsWith('spawn ')&&e.path?.length>=260)throw Error('LIBRARY_PATH_TOO_LONG');
      if(e.code==='ENOSPC')throw Error('LIBRARY_DISK_FULL');
      throw Error(tr('Не удалось выполнить операцию с файлом.'));
    }
  });
}
module.exports={libraryIPC};
