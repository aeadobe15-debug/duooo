import { DoubleSide, MeshStandardMaterial } from './vendor/three.module.mjs';

const layerVertex = `
varying float vPlaHeight;
varying vec3 vPlaLayerAxis;
`;

const layerFragment = `
varying float vPlaHeight;
varying vec3 vPlaLayerAxis;
uniform float plaLayerSpacing;

float plaPixelAverage(float span) {
  float radians = 3.141592654 * span;
  return span > 0.000001 ? sin(radians) / radians : 1.0;
}

float plaHarmonicWeight(vec2 span, float order) {
  vec2 covered = abs(span) * order;
  // Integrate within the pixel, then fade before an unresolved frequency aliases.
  float resolved = 1.0 - smoothstep(0.29, 0.50, length(covered));
  return resolved * plaPixelAverage(covered.x) * plaPixelAverage(covered.y);
}
`;

const layerColor = `
float plaLayerPhase = vPlaHeight / max(plaLayerSpacing, 0.000001);
vec2 plaSpan = vec2(dFdx(plaLayerPhase), dFdy(plaLayerPhase));
float plaFirst = plaHarmonicWeight(plaSpan, 1.0);
float plaSecond = 0.21 * plaHarmonicWeight(plaSpan, 2.0);
float plaThird = 0.055 * plaHarmonicWeight(plaSpan, 3.0);
float plaAngle = 6.283185307 * fract(plaLayerPhase);
// Layer seams sit at the build plate datum and every whole layer above it.
float plaBead = -plaFirst * cos(plaAngle) - plaSecond * cos(2.0 * plaAngle) - plaThird * cos(3.0 * plaAngle);
diffuseColor.rgb *= 1.0 + 0.022 * plaBead;
`;

const layerNormal = `
float plaBeadSlope = 0.47 * (plaFirst * sin(plaAngle)
  + 2.0 * plaSecond * sin(2.0 * plaAngle) + 3.0 * plaThird * sin(3.0 * plaAngle));
vec3 plaAxis = normalize(vPlaLayerAxis);
vec3 plaSurfaceUp = plaAxis - normal * dot(normal, plaAxis);
normal = normalize(normal - plaSurfaceUp * plaBeadSlope);
`;

export function createPrintSurface(color, layerSpacing) {
  const material = new MeshStandardMaterial({
    color, metalness: 0, roughness: 0.57, side: DoubleSide,
  });
  material.onBeforeCompile = shader => {
    shader.uniforms.plaLayerSpacing = layerSpacing;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${layerVertex}`)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPlaHeight = position.z;\nvPlaLayerAxis = normalize(mat3(viewMatrix) * modelMatrix[2].xyz);');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${layerFragment}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${layerColor}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor -= 0.018 * plaBead;')
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${layerNormal}`);
  };
  material.customProgramCacheKey = () => 'formprint-pla-ridges-v2';
  return material;
}
