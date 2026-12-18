function s(n,r){return n.length>0&&n.length<=256&&Array.isArray(r)&&r.includes("chat")&&!r.some(e=>["image","embedding","rerank","audio","speech","transcription"].includes(e))}export{s};
