import { ACCESS_REQUEST_POLICY, platformRequest } from "./platformService";
import { supabase } from "../lib/supabase";
import { SESSION_EXPIRED_EVENT } from "../utils/supabaseAuthRecovery";
jest.mock("../lib/supabase", () => ({ authStorageKey:"sb-test-auth-token", supabase:{auth:{getSession:jest.fn(),refreshSession:jest.fn(),signOut:jest.fn()}} }));
const session = (token="old", id="a") => ({access_token:token,user:{id}});
const answer = (status, payload={ok:true}) => ({status,ok:status<400,json:async()=>payload,body:{cancel:jest.fn()}});
beforeEach(()=>{
 jest.clearAllMocks(); localStorage.clear(); global.fetch=jest.fn();
 supabase.auth.getSession.mockResolvedValue({data:{session:session()}});
 supabase.auth.refreshSession.mockResolvedValue({data:{session:session("new")}});
});
afterEach(()=>{delete global.fetch; jest.useRealTimers();});
test("a 401 refreshes through the SDK once then retries with the new token", async()=>{
 fetch.mockResolvedValueOnce(answer(401)).mockResolvedValueOnce(answer(200));
 await expect(platformRequest("/api/access")).resolves.toEqual({ok:true});
 expect(supabase.auth.refreshSession).toHaveBeenCalledTimes(1);
 expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer new");
});
test("a second 401 is a finite API error, never an infinite refresh or logout",async()=>{
 fetch.mockResolvedValue(answer(401));
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"API_SESSION_REJECTED"});
 expect(fetch).toHaveBeenCalledTimes(2); expect(supabase.auth.refreshSession).toHaveBeenCalledTimes(1);
 expect(supabase.auth.signOut).not.toHaveBeenCalled();
});
test.each([403,500,503,429])("HTTP %s never refreshes or logs out a valid user",async status=>{
 fetch.mockResolvedValue(answer(status,{error:{message:"secret SQL token"}}));
 await expect(platformRequest("/api/access")).rejects.toMatchObject({kind:status===403?"permission_error":"network_error"});
 expect(supabase.auth.refreshSession).not.toHaveBeenCalled(); expect(supabase.auth.signOut).not.toHaveBeenCalled();
});
test("a token rotated in another tab is reused without another rotation",async()=>{
 supabase.auth.getSession.mockResolvedValueOnce({data:{session:session()}}).mockResolvedValue({data:{session:session("tab-new")}});
 fetch.mockResolvedValueOnce(answer(401)).mockResolvedValue(answer(200));
 await platformRequest("/api/access");
 expect(supabase.auth.refreshSession).not.toHaveBeenCalled(); expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer tab-new");
});
test("a request is never replayed with another user's session",async()=>{
 supabase.auth.getSession.mockResolvedValueOnce({data:{session:session()}}).mockResolvedValue({data:{session:session("other-token","b")}});
 fetch.mockResolvedValue(answer(401));
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"SESSION_CHANGED"}); expect(fetch).toHaveBeenCalledTimes(1);
});
test("concurrent 401s share one in-flight SDK refresh",async()=>{
 let resolve; supabase.auth.refreshSession.mockReturnValue(new Promise(done=>{resolve=done;}));
 fetch.mockImplementation(async(_url,options)=>answer(options.headers.Authorization==="Bearer new"?200:401));
 const a=platformRequest("/api/access"); const b=platformRequest("/api/access");
 for(let i=0;i<30;i++) await Promise.resolve();
 expect(supabase.auth.refreshSession).toHaveBeenCalledTimes(1);
 resolve({data:{session:session("new")}}); await Promise.all([a,b]);
 expect(fetch).toHaveBeenCalledTimes(4);
});
test("a definitively invalid refresh ends the local session and preserves unrelated storage",async()=>{
 const expired=jest.fn(); window.addEventListener(SESSION_EXPIRED_EVENT,expired);
 localStorage.setItem("sb-other-auth-token","keep");
 supabase.auth.getSession.mockResolvedValueOnce({data:{session:session()}}).mockResolvedValueOnce({data:{session:session()}}).mockResolvedValue({data:{session:null}});
 supabase.auth.refreshSession.mockResolvedValue({error:{code:"refresh_token_not_found"}});
 fetch.mockResolvedValue(answer(401));
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"SESSION_EXPIRED"});
 expect(expired).toHaveBeenCalledTimes(1); expect(localStorage.getItem("sb-other-auth-token")).toBe("keep");
 expect(fetch).toHaveBeenCalledTimes(1); window.removeEventListener(SESSION_EXPIRED_EVENT,expired);
});
test("aborted requests cannot proceed while session lookup is pending",async()=>{
 const controller=new AbortController(); controller.abort();
 await expect(platformRequest("/api/access",{signal:controller.signal})).rejects.toMatchObject({name:"AbortError"});
 expect(fetch).not.toHaveBeenCalled();
});
test("mutations are not automatically replayed",async()=>{
 fetch.mockResolvedValue(answer(401));
 await expect(platformRequest("/api/access/context",{method:"POST",body:{organizationId:"a"}})).rejects.toMatchObject({code:"API_SESSION_REJECTED"});
 expect(fetch).toHaveBeenCalledTimes(1); expect(supabase.auth.refreshSession).not.toHaveBeenCalled();
});
test("a hung response has a deadline even if a transport ignores abort",async()=>{
 jest.useFakeTimers(); fetch.mockReturnValue(new Promise(()=>{}));
 const request=platformRequest("/api/access"); const expected=expect(request).rejects.toMatchObject({code:"AUTH_TIMEOUT",kind:"network_error",phase:"api_headers",timeoutMs:ACCESS_REQUEST_POLICY.totalTimeoutMs});
 await flush();jest.advanceTimersByTime(90000);await flush();
 expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
 jest.advanceTimersByTime(1000);await flush();expect(fetch).toHaveBeenCalledTimes(2);
 jest.advanceTimersByTime(29000);await expected;
 expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
 expect(jest.getTimerCount()).toBe(0);
 expect(supabase.auth.signOut).not.toHaveBeenCalled();
});

test("a missing SDK session signals expiry instead of leaving a stale logged-in UI",async()=>{
 const expired=jest.fn();window.addEventListener(SESSION_EXPIRED_EVENT,expired);
 supabase.auth.getSession.mockResolvedValue({data:{session:null}});
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"SESSION_EXPIRED"});
 expect(expired).toHaveBeenCalledTimes(1);expect(fetch).not.toHaveBeenCalled();window.removeEventListener(SESSION_EXPIRED_EVENT,expired);
});

async function flush(){for(let i=0;i<40;i++)await Promise.resolve();}
test.each([503,429,"socket"])("a transient %s retries once with the current token without SDK refresh",async failure=>{
 jest.useFakeTimers();
 if(failure==="socket")fetch.mockRejectedValueOnce(new TypeError("Failed to fetch"));
 else fetch.mockResolvedValueOnce(answer(failure));
 fetch.mockResolvedValueOnce(answer(200));
 supabase.auth.getSession.mockResolvedValueOnce({data:{session:session()}}).mockResolvedValue({data:{session:session("rotated")}});
 const request=platformRequest("/api/access");await flush();
 expect(fetch).toHaveBeenCalledTimes(1);jest.advanceTimersByTime(999);await flush();expect(fetch).toHaveBeenCalledTimes(1);
 jest.advanceTimersByTime(1);await expect(request).resolves.toEqual({ok:true});
 expect(fetch).toHaveBeenCalledTimes(2);expect(fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer rotated");
 expect(supabase.auth.refreshSession).not.toHaveBeenCalled();expect(supabase.auth.signOut).not.toHaveBeenCalled();
 expect(jest.getTimerCount()).toBe(0);
});
test("an access denial is never retried, while a persistent outage has only two attempts",async()=>{
 jest.useFakeTimers();fetch.mockResolvedValue(answer(403));
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"PERMISSION_DENIED"});expect(fetch).toHaveBeenCalledTimes(1);
 fetch.mockClear().mockResolvedValue(answer(503));
 const expected=expect(platformRequest("/api/access")).rejects.toMatchObject({code:"NETWORK_ERROR",attempt:2,status:503});
 await flush();jest.advanceTimersByTime(1000);await expected;expect(fetch).toHaveBeenCalledTimes(2);
});
test("an inaccessible session is diagnosed separately from a slow API",async()=>{
 jest.useFakeTimers();supabase.auth.getSession.mockReturnValue(new Promise(()=>{}));
 const expected=expect(platformRequest("/api/access")).rejects.toMatchObject({code:"AUTH_TIMEOUT",phase:"session",elapsedMs:15000,timeoutMs:15000,attempt:0});
 jest.advanceTimersByTime(15000);await expected;expect(fetch).not.toHaveBeenCalled();expect(supabase.auth.signOut).not.toHaveBeenCalled();
 expect(jest.getTimerCount()).toBe(0);
});
test("a stalled response body is bounded by the same overall deadline",async()=>{
 jest.useFakeTimers();fetch.mockResolvedValue({status:200,ok:true,json:()=>new Promise(()=>{})});
 const expected=expect(platformRequest("/api/access")).rejects.toMatchObject({code:"AUTH_TIMEOUT",phase:"api_body",attempt:2});
 await flush();jest.advanceTimersByTime(90000);await flush();jest.advanceTimersByTime(1000);await flush();jest.advanceTimersByTime(29000);await expected;
 expect(fetch.mock.calls.every(([,options])=>options.signal.aborted)).toBe(true);
 expect(jest.getTimerCount()).toBe(0);
});
test("an account change during network retry is never replayed with the next account",async()=>{
 jest.useFakeTimers();fetch.mockResolvedValue(answer(503));
 supabase.auth.getSession.mockResolvedValueOnce({data:{session:session()}}).mockResolvedValue({data:{session:session("other-token","b")}});
 const expected=expect(platformRequest("/api/access")).rejects.toMatchObject({code:"SESSION_CHANGED"});
 await flush();jest.advanceTimersByTime(1000);await expected;expect(fetch).toHaveBeenCalledTimes(1);
});
test("cancelling during backoff stops retries and releases all timers",async()=>{
 jest.useFakeTimers();fetch.mockResolvedValue(answer(503));const controller=new AbortController();
 const expected=expect(platformRequest("/api/access",{signal:controller.signal})).rejects.toMatchObject({name:"AbortError"});
 await flush();controller.abort();await expected;await flush();jest.advanceTimersByTime(120000);
 expect(fetch).toHaveBeenCalledTimes(1);expect(jest.getTimerCount()).toBe(0);
});
test("Retry-After is respected and never shortened to fit a retry",async()=>{
 jest.useFakeTimers();fetch.mockResolvedValue({...answer(429),headers:{get:()=>"5"}});
 const expected=expect(platformRequest("/api/access")).rejects.toMatchObject({code:"NETWORK_ERROR",status:429});
 await flush();jest.advanceTimersByTime(4999);await flush();expect(fetch).toHaveBeenCalledTimes(1);
 jest.advanceTimersByTime(1);await expected;expect(fetch).toHaveBeenCalledTimes(2);
 fetch.mockClear().mockResolvedValue({...answer(429),headers:{get:()=>"300"}});
 await expect(platformRequest("/api/access")).rejects.toMatchObject({code:"NETWORK_ERROR",status:429});expect(fetch).toHaveBeenCalledTimes(1);
});
test("a transient failure never replays mutations or unrelated API reads",async()=>{
 fetch.mockResolvedValue(answer(503));
 await expect(platformRequest("/api/access/context",{method:"POST",body:{organizationId:"a"}})).rejects.toMatchObject({code:"NETWORK_ERROR"});
 await expect(platformRequest("/api/ceo/dashboard")).rejects.toMatchObject({code:"NETWORK_ERROR"});
 expect(fetch).toHaveBeenCalledTimes(2);expect(supabase.auth.refreshSession).not.toHaveBeenCalled();
});
