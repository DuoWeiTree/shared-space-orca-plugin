// 起一个临时 RustFS、建一个大文件文件夹，然后报错或等着被中断。给 leave.test.ts 用。
import fs from 'node:fs'
import path from 'node:path'
import { bigDir } from '../dev/big.ts'
import { startRustfs } from '../dev/rustfs.ts'

const dir = bigDir(process.argv[2]!)
fs.mkdirSync(path.join(dir, 'data'))
fs.writeFileSync(path.join(dir, 'big.bin'), 'x')
const store = await startRustfs(path.join(dir, 'data'))
console.log(JSON.stringify({ dir, name: store.name }))
if (process.argv[3] === 'throw') throw new Error('故意报错')
setInterval(() => {}, 1000)
