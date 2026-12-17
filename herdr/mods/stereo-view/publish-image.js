import { writeFile, unlink } from "fs/promises";
import { appHome, exec } from "herdr";
import { createImageCache, IMAGE_CACHE_INIT } from "./image-pruner.js";

// The shell's binary fs bindings can yield empty files. Decode and verify in a
// local Node process after writing only ASCII through its text binding.
const IMAGE_DECODE = `const fs=require('node:fs'),crypto=require('node:crypto');
const [input,output,id]=process.argv.slice(1),data=Buffer.from(fs.readFileSync(input,'utf8'),'base64');
if(crypto.createHash('sha256').update(data).digest('hex')!==id)process.exit(2);
const temp=output+'.'+process.pid+'.tmp';
try{fs.writeFileSync(temp,data);fs.renameSync(temp,output);}finally{try{fs.unlinkSync(temp)}catch(e){if(e.code!=='ENOENT')throw e}}`;
const imageCache = createImageCache(() => exec("node", ["-e", IMAGE_CACHE_INIT, `${appHome()}/data/stereo-view/images`], { timeout: 5000, host: true }));

/** Chunks are bounded and strictly ordered; the writer then verifies the complete hash. */
export async function collectImage(readChunk) {
  let encoded = "", total = -1;
  while (total < 0 || encoded.length < total) {
    const chunk = await readChunk(encoded.length);
    if (!chunk || !Number.isSafeInteger(chunk.total) || chunk.total < 1 || chunk.total > 22369624 ||
        (total !== -1 && total !== chunk.total) || typeof chunk.data !== "string" || !chunk.data.length ||
        !/^[A-Za-z0-9+/=]+$/.test(chunk.data) || encoded.length + chunk.data.length > chunk.total) throw new Error("Invalid image response");
    total = chunk.total;
    encoded += chunk.data;
  }
  return encoded;
}

/** Validate the SHA-256 asset before exposing a path to the native image loader. */
export async function publishImage(id, mime, encoded) {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid image id");
  const extension = mime === "image/svg+xml" ? "svg"
    : mime === "image/jpeg" ? "jpg" : mime.slice(6).replace(/[^a-z0-9]/g, "") || "png";
  const owner = await imageCache();
  const relative = `data/stereo-view/images/${owner}/${id}.${extension}`;
  const directory = `${appHome()}/data/stereo-view/images/${owner}`;
  const temporary = `${directory}/${id}-${Math.random().toString(36).slice(2)}.base64`;
  await writeFile(temporary, encoded);
  try {
    const decoded = await exec("node", ["-e", IMAGE_DECODE, temporary, `${directory}/${id}.${extension}`, id], { timeout: 15000, host: true });
    if (decoded.code !== 0) throw new Error(`Image data could not be decoded (code ${decoded.code}, stderr ${String(decoded.stderr ?? "").slice(0, 200)})`);
  } finally { await unlink(temporary); }
  return { path: relative, size: Math.floor(encoded.length * 3 / 4) };
}
