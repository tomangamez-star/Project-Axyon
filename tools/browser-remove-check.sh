#!/bin/bash
# Browser verification of the session Remove button (fresh page each run).
set -u
cd /workspace/axyon-wa
TOKEN="${1:?token required}"

agent-browser open "http://127.0.0.1:3111/dashboard" >/dev/null 2>&1
agent-browser eval "localStorage.setItem('architect.token','$TOKEN');'ok'" >/dev/null 2>&1
agent-browser open "http://127.0.0.1:3111/dashboard" >/dev/null 2>&1
sleep 3

echo "=== 1. cards + Remove buttons ==="
agent-browser eval 'JSON.stringify({cards:document.querySelectorAll(".account-card").length,remove:[...document.querySelectorAll("[data-account-action=remove]")].map(b=>b.dataset.session),states:[...document.querySelectorAll(".account-card .badge")].map(b=>b.textContent)})'

echo
echo "=== 2. patch fetch + prompt, click Remove on the logged-out primary ==="
agent-browser eval 'window.__calls=[];window.__of=window.fetch;window.fetch=async function(){const r=await window.__of.apply(this,arguments);try{window.__calls.push({url:String(arguments[0]),status:r.status,body:await r.clone().text()})}catch(e){}return r};window.prompt=function(){return "REMOVE"};"patched"'

agent-browser click '[data-account-action=remove][data-session=architect-primary]'
sleep 3

echo
echo "=== 3. requests produced by the click ==="
agent-browser eval 'JSON.stringify(window.__calls.filter(function(c){return c.url.indexOf("actions/")>=0}).map(function(c){return {url:c.url.replace("http://127.0.0.1:3111",""),status:c.status,body:c.body.slice(0,160)}}))'

echo
echo "=== 4. cards after the action ==="
agent-browser eval 'JSON.stringify({cards:document.querySelectorAll(".account-card").length,states:[...document.querySelectorAll(".account-card .badge")].map(b=>b.textContent)})'
