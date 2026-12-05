'use strict';

// Test-only deterministic full-frame motion. This function is serialized into
// either a generated native BrowserWindow or an unattached captureStream
// canvas, without reading files, screenshots, devices or user content.
function createCaptureScene({width,height,visible,installCapture=false,renderer='canvas2d'}){
  if(installCapture){
    navigator.mediaDevices.getDisplayMedia=async()=>{
      await window.qaConsumeWindow();window.qaScene=createCaptureScene({width,height,visible:false,renderer});
      return window.qaScene.canvas.captureStream(60);
    };
    return true;
  }
  const c=document.createElement('canvas'),tile=document.createElement('canvas');
  c.width=width;c.height=height;tile.width=256;tile.height=160;
  const brush=tile.getContext('2d',{alpha:false});
  const scale=height/720;let seed=167,frames=0,stopped=false,handle=null,next=0;
  const random=()=>seed=seed*16807%2147483647;
  for(let i=0;i<700;i++){
    brush.fillStyle=`hsl(${random()%360} 55% 45%)`;
    brush.fillRect(random()%256,random()%160,3+random()%30,3+random()%26);
  }
  const w=width/scale;
  let drawBody,cleanup=()=>{};
  if(renderer==='webgl2'){
    // Test-only GPU-preferred scene, not a change to the user's capture
    // backend. No getParameter device IDs or readPixels. A failed context
    // must not silently turn the GPU-preferred trial into another renderer.
    const gl=c.getContext('webgl2',{alpha:false,antialias:false,powerPreference:'high-performance'});
    if(!gl)throw Error('WebGL2 fixture source unavailable');
    const compile=(type,text)=>{
      const shader=gl.createShader(type);gl.shaderSource(shader,text);gl.compileShader(shader);
      if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error('Generated shader did not compile');return shader;
    };
    const vertex=compile(gl.VERTEX_SHADER,`#version 300 es
      void main(){vec2 pos=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(pos*2.0-1.0,0.0,1.0);}`);
    const fragment=compile(gl.FRAGMENT_SHADER,`#version 300 es
      precision highp float; uniform vec2 size;uniform float frame;uniform sampler2D pattern;
      out vec4 result;
      void main(){vec2 p=vec2(gl_FragCoord.x/size.x,1.0-gl_FragCoord.y/size.y);
        vec2 shift=vec2(mod(frame*3.0,256.0),mod(frame*2.0,160.0));
        vec2 xy=p*vec2(size.x*720.0/size.y,720.0);
        vec3 color=texture(pattern,(xy-shift)/vec2(256.0,160.0)).rgb;
        // A moving textured grid plus simple independent moving cells keeps
        // whole-frame changes significant without a per-pixel object loop.
        vec2 cell=mod(xy-vec2(frame*3.0,frame*2.0),vec2(167.0,121.0));
        if(cell.x<50.0&&cell.y<32.0)color=vec3(163,131,58)/255.0;
        if(p.y>.04&&p.y<.14){if(p.x>.04&&p.x<.14)color=vec3(237,22,204)/255.0;
          else if(p.x>.86&&p.x<.96)color=vec3(19,205,220)/255.0;}
        result=vec4(color,1.0);
      }`);
    const program=gl.createProgram();gl.attachShader(program,vertex);gl.attachShader(program,fragment);gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('Generated shader did not link');
    gl.deleteShader(vertex);gl.deleteShader(fragment);gl.useProgram(program);gl.viewport(0,0,width,height);
    const texture=gl.createTexture();gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,tile);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
    gl.uniform1i(gl.getUniformLocation(program,'pattern'),0);gl.uniform2f(gl.getUniformLocation(program,'size'),width,height);
    const frameLocation=gl.getUniformLocation(program,'frame'),vao=gl.createVertexArray();gl.bindVertexArray(vao);
    drawBody=()=>{if(gl.isContextLost())throw Error('Generated WebGL source context lost');gl.uniform1f(frameLocation,frames);gl.drawArrays(gl.TRIANGLES,0,3);gl.flush();};
    cleanup=()=>{gl.deleteVertexArray(vao);gl.deleteTexture(texture);gl.deleteProgram(program);};
  }else{
    if(renderer!=='canvas2d')throw Error('Unknown fixture renderer');
    const context=c.getContext('2d',{alpha:false}),pattern=context.createPattern(tile,'repeat');context.scale(scale,scale);
    drawBody=()=>{
    context.save();context.translate(frames*3%256,frames*2%160);
    context.fillStyle=pattern;context.fillRect(-256,-160,w+256,720+160);context.restore();
    for(let i=0;i<24;i++){
      context.fillStyle=i%2?'#194459':'#a3833a';
      const x=(i*157+frames*(1+i%3)*3)%w,y=(i*37+140+Math.round(20*Math.sin((frames+i)/20)))%720;
      context.fillRect(x,y,50,32);
    }
    // Two stable markers in known regions attest that the actual viewer
    // receives this fixture, not a different window or a constant blank frame.
    context.fillStyle='#ed16cc';context.fillRect(w*.04,720*.04,w*.10,720*.10);
    context.fillStyle='#13cddc';context.fillRect(w*.86,720*.04,w*.10,720*.10);
    };
  }
  function draw(){
    if(stopped)return;
    drawBody();
    frames++;
  }
  draw();
  if(visible){
    c.style.cssText='display:block;width:100vw;height:100vh';document.body.append(c);
    // Use the animation clock without counting catch-up bursts as frames.
    const tick=time=>{
      if(stopped)return;
      if(time+1>=next){draw();next=next?Math.max(next+1000/60,time-1):time+1000/60;}
      handle=requestAnimationFrame(tick);
    };handle=requestAnimationFrame(tick);
  }else handle=setInterval(draw,1000/60);
  return {canvas:c,counter:()=>({frames,width:c.width,height:c.height,time:performance.now(),renderer}),stop:()=>{
    stopped=true;if(visible)cancelAnimationFrame(handle);else clearInterval(handle);cleanup();c.remove();
  }};
}
module.exports={createCaptureScene};
