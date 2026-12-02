export function extractPprRegionFragment(html: string): string {
  if (!/<!doctype|<html[\s>]/i.test(html)) return html;

  const mountMatch = html.match(
    /<div\s+[^>]*(?:id=["']app["']|data-evjs-mount=["'][^"']+["'])[^>]*>/i,
  );
  if (mountMatch?.[0] && mountMatch.index !== undefined) {
    const fragment = extractBalancedDivContent(
      html,
      mountMatch.index,
      mountMatch[0].length,
    );
    if (fragment) return fragment;
  }

  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch?.[1]) {
    return bodyMatch[1].replace(/<script\b[\s\S]*?<\/script>/gi, "").trim();
  }

  return html;
}

export function replacePprRegionPlaceholder(
  html: string,
  regionId: string,
  fragment: string,
): string {
  const range = findPprRegionPlaceholderRange(html, regionId);
  if (!range) return replaceFirstSuspenseFallback(html, fragment);
  return `${html.slice(0, range.start)}${fragment}${html.slice(range.end)}`;
}

export function splitHtmlForPprStream(html: string): {
  head: string;
  tail: string;
} {
  const closeBody = html.match(/<\/body\s*>/i);
  if (!closeBody || closeBody.index === undefined) {
    return { head: html, tail: "" };
  }

  return {
    head: html.slice(0, closeBody.index),
    tail: html.slice(closeBody.index),
  };
}

export function createPprStreamPatch(
  regionId: string,
  fragment: string,
): string {
  return [
    `<script data-evjs-ppr-stream-region="${escapeHtmlAttribute(regionId)}">`,
    "(function(){",
    `var regionId=${jsonForInlineScript(regionId)};`,
    `var html=${jsonForInlineScript(fragment)};`,
    "var currentScript=document.currentScript;",
    "var template=document.createElement('template');",
    "template.innerHTML=html;",
    "var root=document.body||document.documentElement;",
    "var explicit=document.querySelectorAll('[data-evjs-ppr-region]');",
    "for(var i=0;i<explicit.length;i++){",
    "var target=explicit[i];",
    "if(target.getAttribute('data-evjs-ppr-region')===regionId){",
    "target.replaceWith(template.content.cloneNode(true));",
    "if(currentScript)currentScript.remove();return;",
    "}",
    "}",
    "var walker=document.createTreeWalker(root,128);",
    "var start=null,depth=0,node;",
    "while((node=walker.nextNode())){",
    "var value=node.nodeValue||'';",
    "if(!start){if(value==='$!'||value==='$?'){start=node;depth=1;}continue;}",
    "if(value==='$'||value==='$!'||value==='$?'){depth++;continue;}",
    "if(value==='/$'){",
    "depth--;",
    "if(depth===0){",
    "var range=document.createRange();",
    "range.setStartBefore(start);range.setEndAfter(node);",
    "range.deleteContents();",
    "range.insertNode(template.content.cloneNode(true));",
    "if(currentScript)currentScript.remove();return;",
    "}",
    "}",
    "}",
    "})();",
    "</script>",
  ].join("");
}

export function createPprStreamErrorPatch(regionId: string): string {
  return [
    `<script data-evjs-ppr-stream-error="${escapeHtmlAttribute(regionId)}">`,
    "(function(){",
    `var regionId=${jsonForInlineScript(regionId)};`,
    "var currentScript=document.currentScript;",
    "var explicit=document.querySelectorAll('[data-evjs-ppr-region]');",
    "for(var i=0;i<explicit.length;i++){",
    "var target=explicit[i];",
    "if(target.getAttribute('data-evjs-ppr-region')===regionId){",
    "target.setAttribute('data-evjs-ppr-error','true');",
    "break;",
    "}",
    "}",
    "if(currentScript)currentScript.remove();",
    "})();",
    "</script>",
  ].join("");
}

export function escapeHtmlCommentText(value: string): string {
  return value.replace(/--/g, "- -").replace(/>/g, "&gt;");
}

function jsonForInlineScript(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function findPprRegionPlaceholderRange(
  html: string,
  regionId: string,
): { start: number; end: number } | undefined {
  const openPattern = new RegExp(
    `<([A-Za-z][\\w:-]*)\\b[^>]*\\sdata-evjs-ppr-region=(["'])${escapeRegExp(regionId)}\\2[^>]*>`,
    "i",
  );
  const match = openPattern.exec(html);
  if (!match?.[0] || match.index === undefined) return undefined;

  const tagName = match[1];
  const start = match.index;
  const openTag = match[0];
  if (openTag.endsWith("/>")) {
    return {
      start,
      end: start + openTag.length,
    };
  }

  const end = findBalancedElementEnd(html, tagName, start, openTag.length);
  return end === undefined ? undefined : { start, end };
}

function replaceFirstSuspenseFallback(html: string, fragment: string): string {
  const range = findFirstSuspenseFallbackRange(html);
  if (!range) return html;
  return `${html.slice(0, range.start)}${fragment}${html.slice(range.end)}`;
}

function findFirstSuspenseFallbackRange(
  html: string,
): { start: number; end: number } | undefined {
  const markerPattern = /<!--\$(?:[!?])?-->|<!--\/\$-->/g;
  let fallbackStart: number | undefined;
  let depth = 0;

  for (
    let match = markerPattern.exec(html);
    match;
    match = markerPattern.exec(html)
  ) {
    const marker = match[0];
    if (fallbackStart === undefined) {
      if (marker === "<!--$!-->" || marker === "<!--$?-->") {
        fallbackStart = match.index;
        depth = 1;
      }
      continue;
    }

    if (marker === "<!--/$-->") {
      depth -= 1;
      if (depth === 0) {
        return {
          start: fallbackStart,
          end: match.index + marker.length,
        };
      }
      continue;
    }

    depth += 1;
  }

  return undefined;
}

function findBalancedElementEnd(
  html: string,
  tagName: string,
  openIndex: number,
  openLength: number,
): number | undefined {
  const tagPattern = new RegExp(`</?${escapeRegExp(tagName)}\\b[^>]*>`, "gi");
  tagPattern.lastIndex = openIndex + openLength;
  let depth = 1;

  for (
    let match = tagPattern.exec(html);
    match;
    match = tagPattern.exec(html)
  ) {
    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) return match.index + tag.length;
      continue;
    }

    if (!tag.endsWith("/>")) {
      depth += 1;
    }
  }

  return undefined;
}

function extractBalancedDivContent(
  html: string,
  openIndex: number,
  openLength: number,
): string | undefined {
  const tagPattern = /<\/?div\b[^>]*>/gi;
  tagPattern.lastIndex = openIndex + openLength;
  let depth = 1;

  for (
    let match = tagPattern.exec(html);
    match;
    match = tagPattern.exec(html)
  ) {
    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(openIndex + openLength, match.index).trim();
      }
      continue;
    }

    if (!tag.endsWith("/>")) {
      depth += 1;
    }
  }

  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
