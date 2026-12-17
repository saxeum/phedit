'use strict';

// Dual-mode module: `require()` in Node (unit tests), `window.Phedit.<name>` in
// the renderer. The renderer is loaded as classic scripts (no build step, and
// ES modules do not work over file://), so each module is an IIFE that exports
// to a namespace. Load order lives in index.html. See docs/testing.md.

(function () {
  const IS_NODE = typeof module === 'object' && module.exports;
  // ---------------------------------------------------------------------------
  // Shaders
  // ---------------------------------------------------------------------------

  const VERT_SRC = `#version 300 es
  layout(location = 0) in vec2 aCorner;   // unit quad
  layout(location = 1) in vec4 aRect;     // x, y, w, h  in device pixels
  layout(location = 2) in vec4 aUV;       // u0, v0, u1, v1
  layout(location = 3) in vec4 aColor;    // straight alpha

  uniform vec2 uViewport;

  out vec2 vUV;
  out vec4 vColor;

  void main() {
    vec2 p = aRect.xy + aCorner * aRect.zw;
    vec2 ndc = (p / uViewport) * 2.0 - 1.0;
    gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
    vUV = mix(aUV.xy, aUV.zw, aCorner);
    vColor = aColor;
  }`;

  const FRAG_SRC = `#version 300 es
  precision mediump float;

  uniform sampler2D uAtlas;

  in vec2 vUV;
  in vec4 vColor;
  out vec4 outColor;

  void main() {
    // Coverage comes from Chromium's own rasteriser, so the result matches
    // DOM text exactly. Composite premultiplied, in sRGB, like the compositor.
    float a = texture(uAtlas, vUV).a * vColor.a;
    outColor = vec4(vColor.rgb * a, a);
  }`;

  function compile(gl, type, src) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || 'shader compile failed');
    }
    return shader;
  }
  const api = { VERT_SRC, FRAG_SRC, compile };
  if (IS_NODE) module.exports = api;
  else (window.Phedit = window.Phedit || {}).shaders = api;
})();
