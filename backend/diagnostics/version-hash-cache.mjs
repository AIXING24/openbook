import {phaseVersionHash} from './phase-version-proof.mjs';

export function createVersionHashPolicy(compute = phaseVersionHash) {
  let previous;
  return async (environment, policy) => {
    if (!['fresh', 'cached'].includes(policy)) throw Error('Fixed version hash policy required');
    if (policy === 'fresh') return {hash: await compute(environment), cacheHit: false};
    let id;
    try {
      id = environment.AUTH_VERSION?.id;
    } catch {
      return {hash: null, cacheHit: false};
    }
    if (typeof id !== 'string') return {hash: null, cacheHit: false};
    if (previous?.id === id) return {hash: previous.hash, cacheHit: true};
    const hash = await compute({AUTH_VERSION: {id}});
    if (hash) previous = {id, hash};
    return {hash, cacheHit: false};
  };
}
