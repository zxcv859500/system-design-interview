import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBrowserId } from '../frontend/lib/browser-id.ts';

const nativeCrypto=globalThis.crypto;
function withCrypto(value:unknown,check:()=>void) {
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'crypto')!;
  Object.defineProperty(globalThis,'crypto',{configurable:true,value});
  try {check();} finally {Object.defineProperty(globalThis,'crypto',descriptor);}
}

test('uses native randomUUID when available',()=>{
  const expected='bd2a0d30-b6bc-47c4-823d-18a06cab6a60';
  let calls=0;
  withCrypto({randomUUID(){calls++;return expected;},getRandomValues(){assert.fail('native UUID should be preferred');}},()=>{
    assert.equal(randomBrowserId(),expected);
    assert.equal(calls,1);
  });
});

test('HTTP fallback sets RFC4122 version and variant bits from random bytes',()=>{
  for(const [fill,expected] of [[0,'00000000-0000-4000-8000-000000000000'],[255,'ffffffff-ffff-4fff-bfff-ffffffffffff']] as const) {
    let calls=0;
    withCrypto({randomUUID:undefined,getRandomValues(bytes:Uint8Array){calls++;assert.equal(bytes.length,16);return bytes.fill(fill);}},()=>{
      assert.equal(randomBrowserId(),expected);
      assert.equal(calls,1);
    });
  }
});

test('HTTP fallback without randomUUID creates valid distinct UUIDs using Web Crypto',()=>{
  withCrypto({randomUUID:undefined,getRandomValues:nativeCrypto.getRandomValues.bind(nativeCrypto)},()=>{
    const ids=Array.from({length:1000},()=>randomBrowserId());
    for(const id of ids) assert.match(id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(new Set(ids).size,ids.length);
  });
});

test('fails instead of using an insecure random fallback when Web Crypto is absent',()=>{
  withCrypto(undefined,()=>assert.throws(()=>randomBrowserId(),/안전한 요청 ID/));
});
