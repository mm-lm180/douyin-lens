// 插件辅助函数单元测试：node test/plugin.test.mjs
// 覆盖：分享文案取链接 / 内网地址拦截 / 均匀抽帧 / 解析器配置。
import assert from 'node:assert/strict'
import { getUrl, assertSafeUrl, selectEvenly, resolveParsers } from '../index.js'

assert.equal(getUrl('复制打开抖音 https://v.douyin.com/abc123/。'), 'https://v.douyin.com/abc123/')
assert.equal(getUrl('看这个https://v.douyin.com/xyz/，好看'), 'https://v.douyin.com/xyz/')
assert.equal(getUrl('https://v.douyin.com/abc/?a=1&b=2)'), 'https://v.douyin.com/abc/?a=1&b=2')
assert.throws(() => getUrl('没有链接的文案'), /没有找到抖音分享链接/)

assert.equal(assertSafeUrl('https://v.douyin.com/abc/'), 'https://v.douyin.com/abc/')
for (const bad of [
  'http://127.0.0.1/a',
  'http://10.0.0.1/a',
  'http://192.168.1.2/a',
  'http://172.16.0.1/a',
  'http://localhost/a',
  'http://[::1]/a',
  'ftp://v.douyin.com/a',
  'not-a-url'
]) {
  assert.throws(() => assertSafeUrl(bad), /媒体地址|拒绝下载/)
}

assert.deepEqual(selectEvenly([1, 2, 3, 4, 5], 3), [1, 3, 5])
assert.deepEqual(selectEvenly([1, 2, 3], 5), [1, 2, 3])
assert.deepEqual(selectEvenly([1, 2, 3, 4], 1), [2])
assert.deepEqual(selectEvenly([1, 2], 0), [1])

assert.deepEqual(resolveParsers(), ['https://videoapi.funjs.top/api/parseUrl/query?url='])
assert.deepEqual(resolveParsers({ parsers: 'https://a.example/p?url=, http://insecure.example/p?url=' }), ['https://a.example/p?url='])
assert.deepEqual(resolveParsers({ parsers: ['http://only-http.example/p?url='] }), ['https://videoapi.funjs.top/api/parseUrl/query?url='])

console.log('plugin helper tests passed')
