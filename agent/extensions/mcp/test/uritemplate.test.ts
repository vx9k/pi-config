import assert from "node:assert/strict";
import { test } from "node:test";
import { expandUriTemplate, uriTemplateVariables, UriTemplateError } from "../uritemplate.ts";

test("URI template level 1-3 operators expand like the RFC examples", () => {
  const vars = {
    var: "value",
    hello: "Hello World!",
    path: "/foo/bar",
    list: ["red", "green", "blue"],
    keys: { semi: ";", dot: ".", comma: "," },
    empty: "",
  };
  assert.equal(expandUriTemplate("{var}", vars), "value");
  assert.equal(expandUriTemplate("{hello}", vars), "Hello%20World%21");
  assert.equal(expandUriTemplate("{+path}/here", vars), "/foo/bar/here");
  assert.equal(expandUriTemplate("{?var,hello}", vars), "?var=value&hello=Hello%20World%21");
  assert.equal(expandUriTemplate("{&var}", vars), "&var=value");
  assert.equal(expandUriTemplate("{#path}", vars), "#/foo/bar");
  assert.equal(expandUriTemplate("{.var}", vars), ".value");
  assert.equal(expandUriTemplate("{/list}", vars), "/red,green,blue");
  assert.equal(expandUriTemplate("{/list*}", vars), "/red/green/blue");
  assert.equal(expandUriTemplate("{?list*}", vars), "?list=red&list=green&list=blue");
  assert.equal(expandUriTemplate("{;var,empty}", vars), ";var=value;empty");
  assert.equal(expandUriTemplate("file:///{path}", vars), "file:///%2Ffoo%2Fbar");
});

test("URI template prefix modifiers and missing variables", () => {
  assert.equal(expandUriTemplate("{var:3}", { var: "value" }), "val");
  assert.equal(expandUriTemplate("{+var:8}", { var: "value" }), "value");
  assert.equal(expandUriTemplate("/users{/id}{?q}", { id: 7 }), "/users/7");
  assert.equal(expandUriTemplate("{missing}", {}), "");
  assert.equal(expandUriTemplate("{?missing}", {}), "");
  assert.deepEqual(uriTemplateVariables("repos{/owner}{/repo}{?ref,path}"), ["owner", "repo", "ref", "path"]);
});

test("URI template rejects malformed expressions", () => {
  assert.throws(() => expandUriTemplate("{unterminated", {}), UriTemplateError);
  assert.throws(() => expandUriTemplate("{}", {}), UriTemplateError);
  assert.throws(() => expandUriTemplate("{:01}", { a: "x" }), UriTemplateError);
  assert.throws(() => expandUriTemplate("{a b}", {}), UriTemplateError);
});
