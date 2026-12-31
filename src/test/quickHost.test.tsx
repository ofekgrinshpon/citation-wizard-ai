import { fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitQuickInput } from "../../supabase/functions/_shared/quickSplit";
import { quickRecord } from "../../supabase/functions/citation-chat/quickRecords";
import { bindQuickRequest, decodeQuickReceipt, quickHint } from "@/lib/quickCitationApi";
import type { CitationPassStatus } from "@/lib/citationPassClient";
const mock = vi.hoisted(()=>({
  office:false,remaining:3,
  passes:[] as CitationPassStatus[], passLoading:false, passResolved:true, passError:false,
  isAdmin:false, quotaLoading:false, quotaError:false,
  account:"offline-test",invoke:vi.fn(),single:vi.fn(),classify:vi.fn(),increment:vi.fn(),copy:vi.fn(),refresh:vi.fn(),
}));
vi.mock("@/hooks/useAuth",()=>({useAuth:()=>({user:{id:mock.account},loading:false,isAdmin:mock.isAdmin,isAdminResolved:true})}));
vi.mock("@/hooks/useProjects",()=>({useProjects:()=>({currentProject:null})}));
vi.mock("@/hooks/useActivityLog",()=>({useActivityLog:()=>({log:vi.fn()})}));
vi.mock("@/hooks/useOffice",()=>({useOffice:()=>({isOfficeAddin:mock.office})}));
vi.mock("@/hooks/useSubscription",()=>({useSubscription:()=>({isLimitReached:false,incrementCount:mock.increment})}));
vi.mock("@/hooks/useCredits",()=>({useCredits:()=>({planMeta:{label:"test"}})}));
vi.mock("@/hooks/useCitationPasses",()=>({useCitationCheckoutReady:()=>false,useCitationPasses:()=>({
  passes:mock.passes,resolved:mock.passResolved,error:mock.passError,loading:mock.passLoading,
})}));
vi.mock("@/hooks/useCitationSourceQuota",()=>({useCitationSourceQuota:()=>({
  sourceQuota:{remaining:mock.remaining,loading:mock.quotaLoading},quotaError:mock.quotaError,refreshQuota:mock.refresh,
})}));
vi.mock("@/integrations/supabase/client",()=>({supabase:{
  auth:{getSession:async()=>({data:{session:{user:{id:mock.account},access_token:"fake"}}})},
  functions:{invoke:mock.invoke},
}}));
vi.mock("@/lib/sourceTypeClassifier",()=>({resolveSourceType:mock.classify}));
vi.mock("@/lib/functionError",()=>({invokeFunction:mock.single,retryCitationFunction:vi.fn(),citationRetryDisclosure:vi.fn()}));
vi.mock("@/lib/clipboard",()=>({copyRichText:mock.copy}));
vi.mock("@/lib/verifiedSources",()=>({findVerifiedSourceMatch:async()=>null,findSimilarVerifiedSource:async()=>null,
  classifyVerifiedSource:vi.fn(),ensureVerifiedSources:vi.fn(async()=>({added:0,skipped:0,invalid:0}))}));
vi.mock("@/lib/citationHistorySave",()=>({saveCitationHistoryRecord:vi.fn(async()=>({}))}));
vi.mock("@/components/FootnotesSection",()=>({WordFootnotePane:()=>null,FootnotesSection:()=>null}));
vi.mock("@/components/VerifiedAutocomplete",()=>({
  VerifiedAutocomplete:({value,onChange,onSelectCitation,onKeyDown}:{
    value:string;onChange:(s:string)=>void;onSelectCitation:(s:string)=>void;onKeyDown:React.KeyboardEventHandler;
  })=><>
    <textarea aria-label="entry" value={value} onChange={e=>onChange(e.target.value)} onKeyDown={onKeyDown} />
    <button onClick={()=>{onChange("חוק העונשין");onSelectCitation("חוק העונשין, התשל״ז–1977");}}>autocomplete</button>
  </>,
}));
vi.mock("@/components/research-chat/ResearchConversationSidebar",()=>({ResearchConversationSidebar:()=>null}));
for (const name of ["AppSidebar","CitationHistorySidebar","QAHistorySidebar","BibliographyGenerator","LegalQAChat",
  "CitationRequestStatusLink","VerifiedSuggestionCard","PublicationIntegrityCard","BillTypeSelector","TreatyTypeSelector"]) {
  vi.doMock("@/components/"+name,()=>({[name]:()=>null}));
}
const raw = "חוק־יסוד: כבוד האדם וחירותו; חוק העונשין";
const parts = splitQuickInput(raw);
const first = quickRecord(parts[0].text)!.slice(0,-1);
const last = quickRecord(parts[1].text)!;
function receipt(groupId:string,fail=false) {
  const items = parts.map((part,index)=>({...part,index,requestId:"quick-item:"+index,
    output:index ? (fail ? part.text+" [לא הושלם]" : last) : first,
    charged:index && fail ? 0 : 1,status:index && fail ? "failed" as const : "succeeded" as const}));
  return {ok:true,groupId,projectId:null,raw,items,charged:fail?1:2,reserved:0,output:items.map(i=>i.output).join("; ")};
}
async function mount() {
  const {default:Index} = await import("@/pages/Index");
  render(<MemoryRouter><Index /></MemoryRouter>);
}
function submit(text:string) {
  fireEvent.change(screen.getByLabelText("entry"),{target:{value:text}});
  fireEvent.click(document.querySelector(".btn-send")!);
}
const confirm = ()=>fireEvent.click(screen.getByRole("button",{name:"צור 2 אזכורים (עד 2 יחידות)"}));
beforeEach(()=>{
  vi.stubEnv("VITE_QUICK_CITATION_GROUPS","1");
  vi.stubGlobal("crypto",webcrypto);
  vi.stubGlobal("fetch",vi.fn(()=>{throw Error("offline test");}));
  Element.prototype.scrollIntoView=vi.fn();
  mock.account="offline-test";
  mock.office=false;
  mock.remaining=3;
  mock.passes=[];mock.passLoading=false;mock.passResolved=true;mock.passError=false;
  mock.isAdmin=false;mock.quotaLoading=false;mock.quotaError=false;
  localStorage.clear();sessionStorage.clear();vi.resetAllMocks();
  mock.invoke.mockImplementation(async (_name,{body})=>({data:receipt(body.quickGroup.groupId)}));
  mock.classify.mockResolvedValue({sourceType:"primary_legislation",source:"regex"});
  mock.copy.mockResolvedValue(undefined);
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();vi.unstubAllEnvs();});
describe("first citation screen",()=>{
  const pass: CitationPassStatus = {id:"order",offerId:"citation_pro_v1",status:"pending",
    activatedAt:null,expiresAt:null,usedRatio:0};
  it("does not scroll, send or charge when an example fills the empty form",async()=>{
    mock.remaining=5;
    await mount();
    const send=screen.getByRole("button",{name:"יצירת אזכור"});
    expect(send).toBeDisabled();
    expect(screen.getByText("נותרו 5 אזכורים בחינם")).toBeVisible();
    fireEvent.click(screen.getByRole("button",{name:/אפרופים/}));
    expect(screen.getByLabelText("entry")).toHaveValue('ע"א 4628/93');
    expect(send).toBeEnabled();
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(mock.single).not.toHaveBeenCalled();
    expect(mock.increment).not.toHaveBeenCalled();
  });
  it.each([1,5])("keeps %i free source(s) visible during a pending checkout refresh",async remaining=>{
    mock.passes=[pass];mock.remaining=remaining;mock.passLoading=true;
    await mount();
    expect(screen.getByText(remaining===1?"נותר אזכור אחד בחינם":"נותרו 5 אזכורים בחינם")).toBeVisible();
  });
  it("ignores a past expiry even before its status is refreshed",async()=>{
    mock.passes=[{...pass,status:"active",expiresAt:"2001-01-01T00:00:00Z"}];
    await mount();
    expect(screen.getByText("נותרו 3 אזכורים בחינם")).toBeVisible();
  });
  it.each(["active","exhausted"] as const)("keeps a settled %s pass separate from trial messaging",async status=>{
    mock.passes=[{...pass,status,usedRatio:status==="active"?0.7:1}];
    await mount();
    expect(screen.queryByText(/אזכורים בחינם/)).toBeNull();
    expect(screen.getByText(/אזכורים בחבילה/)).toBeVisible();
  });
  it.each([{passError:true},{passResolved:false},{quotaError:true},{quotaLoading:true},{isAdmin:true},{remaining:0}])(
    "does not display a misleading free count with %j",async state=>{
      Object.assign(mock,state);
      await mount();
      expect(screen.queryByText(/נותרו .* אזכורים בחינם/)).toBeNull();
    });
});
describe("real Quick Cite page with offline transport",()=>{
  it("does no work before approval and restores the draft on cancel",async()=>{
    await mount();submit(raw);
    expect(screen.getByText("זוהו 2 מקורות")).toBeInTheDocument();
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(mock.classify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("ביטול"));
    expect(screen.getByLabelText("entry")).toHaveValue(raw);
    expect(mock.increment).not.toHaveBeenCalled();
  });
  it("sends a single approved group and copies the same canonical string in both formats",async()=>{
    await mount();submit(raw);confirm();
    const copy=await screen.findByText("העתק את כל הפלט");
    expect(mock.invoke).toHaveBeenCalledOnce();
    expect(mock.invoke.mock.calls[0][1].body.quickGroup).toMatchObject({action:"create",parts,raw});
    expect(mock.single).not.toHaveBeenCalled();
    expect(mock.increment).not.toHaveBeenCalled();
    expect(mock.refresh).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("הפלט המלא").textContent).toBe(first+"; "+last);
    fireEvent.click(copy);
    expect(mock.copy.mock.calls[0][1]).toBe(first+"; "+last);
    expect(mock.copy.mock.calls[0][0]).toContain("150; חוק העונשין");
  });
  it("preserves a pasted newline on Shift+Enter and opens review on Enter before any charge",async()=>{
    await mount();
    const text="GDPR\nשם בס’ 5(1).";
    const input=screen.getByLabelText("entry");
    fireEvent.change(input,{target:{value:text}});
    fireEvent.keyDown(input,{key:"Enter",shiftKey:true});
    expect(screen.queryByLabelText("בדיקת המקורות")).toBeNull();
    fireEvent.keyDown(input,{key:"Enter"});
    expect(screen.getByText("צור אזכור אחד (עד יחידה אחת)")).toBeEnabled();
    expect(screen.getByText("שם בס’ 5(1).")).toBeInTheDocument();
    expect(mock.classify).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(mock.increment).not.toHaveBeenCalled();
  });
  it("recovers a lost acknowledgement by group ID after remount without creating another request",async()=>{
    mock.invoke.mockRejectedValueOnce(Error("lost"));
    await mount();submit(raw);confirm();
    await screen.findByText("בדיקת מצב");
    cleanup();await mount();
    await screen.findByText("העתק את כל הפלט");
    const actions=mock.invoke.mock.calls.map(c=>c[1].body.quickGroup);
    expect(actions.map(a=>a.action)).toEqual(["create","get"]);
    expect(actions[0].groupId).toBe(actions[1].groupId);
  });
  it("requires a fresh approval to replace a deleted group and does not clear an ID on a GET miss",async()=>{
    mock.invoke.mockRejectedValueOnce(Error("lost"))
      .mockResolvedValueOnce({data:{ok:false,error:"GROUP_NOT_FOUND"}})
      .mockResolvedValueOnce({data:{ok:false,error:"GROUP_NOT_FOUND"}});
    await mount();submit(raw);confirm();
    fireEvent.click(await screen.findByText("בדיקת מצב"));
    await screen.findByText(/הבקשה לא נמצאה/);
    confirm();
    await screen.findByText(/הבקשה הקודמת נמחקה/);
    expect(mock.invoke).toHaveBeenCalledTimes(3);
    confirm();
    await screen.findByText("העתק את כל הפלט");
    const actions=mock.invoke.mock.calls.map(c=>c[1].body.quickGroup);
    expect(actions.map(a=>a.action)).toEqual(["create","get","create","create"]);
    expect(new Set(actions.slice(0,3).map(a=>a.groupId)).size).toBe(1);
    expect(actions[3].groupId).not.toBe(actions[0].groupId);
  });
  it("only offers retry for the failed request id",async()=>{
    mock.invoke.mockImplementationOnce(async(_name,{body})=>({data:receipt(body.quickGroup.groupId,true)}));
    await mount();submit(raw);confirm();
    fireEvent.click(await screen.findByText(/נסה שוב את פריט 2/));
    await waitFor(()=>expect(screen.getByLabelText("הפלט המלא")).toHaveTextContent(last));
    expect(mock.invoke.mock.calls[1][1].body.quickGroup).toEqual({
      version:1,action:"retry",retryOf:"quick-item:1",projectId:null,groupId:mock.invoke.mock.calls[0][1].body.quickGroup.groupId,
    });
  });
  it("shows insufficient quota while preserving both items and does not fallback to a single call",async()=>{
    mock.invoke.mockResolvedValueOnce({data:{ok:false,error:"INSUFFICIENT_CREDITS"}});
    await mount();submit(raw);confirm();await screen.findByText(/אין מספיק יחידות/);
    expect(mock.single).not.toHaveBeenCalled();expect(mock.increment).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("ביטול"));
    expect(screen.getByLabelText("entry")).toHaveValue(raw);
  });
  it("retains the ordinary single-source classifier and no group transmission",async()=>{
    await mount();submit("חוק החוזים האחידים");
    await waitFor(()=>expect(mock.classify).toHaveBeenCalledOnce());
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("בדיקת המקורות")).toBeNull();
  });
  it("keeps the original paste across a refresh when intercepting an autocomplete selection",async()=>{
    await mount();
    fireEvent.change(screen.getByLabelText("entry"),{target:{value:raw}});
    fireEvent.click(screen.getByText("autocomplete"));
    expect(screen.getByText("זוהו 2 מקורות")).toBeInTheDocument();
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(mock.single).not.toHaveBeenCalled();
    cleanup();await mount();
    expect(screen.getByLabelText("entry")).toHaveValue(raw);
  });
  it("allows saving free references at zero quota while blocking paid requests by button and keyboard",async()=>{
    mock.remaining=0;await mount();
    for(const input of ["חוק העונשין",raw]) {
      submit(input);
      expect(document.querySelector(".btn-send")).toBeDisabled();
      fireEvent.keyDown(screen.getByLabelText("entry"),{key:"Enter"});
      expect(screen.queryByLabelText("בדיקת המקורות")).toBeNull();
    }
    expect(mock.classify).not.toHaveBeenCalled();
    expect(mock.single).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    const text="שם; לעיל ה״ש 3";
    mock.invoke.mockImplementationOnce(async(_name,{body})=>{
      const items=splitQuickInput(text).map((part,index)=>({...part,index,output:part.text,
        status:"preserved",charged:0,requestId:null}));
      return {data:{ok:true,groupId:body.quickGroup.groupId,projectId:null,raw:text,
        items,output:text,charged:0,reserved:0}};
    });
    submit(text);
    fireEvent.click(screen.getByText("שמירה ללא חיוב"));
    expect(await screen.findByLabelText("הפלט המלא")).toHaveTextContent(text);
    expect(mock.invoke).toHaveBeenCalledOnce();
    expect(mock.invoke.mock.calls[0][1].body.quickGroup.hints).toEqual([null,null]);
    expect(mock.increment).not.toHaveBeenCalled();
  });
  it("leaves the Word add-in on the legacy path when the web feature is enabled",async()=>{
    mock.office=true;await mount();submit(raw);
    await waitFor(()=>expect(mock.classify).toHaveBeenCalledOnce());
    expect(mock.invoke).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("בדיקת המקורות")).toBeNull();
  });
  it("keeps the legacy UI when disabled",async()=>{
    vi.stubEnv("VITE_QUICK_CITATION_GROUPS","0");await mount();submit(raw);
    await waitFor(()=>expect(mock.classify).toHaveBeenCalledOnce());
    expect(mock.invoke).not.toHaveBeenCalled();
  });
  it("does not accept a truncated, reordered or mis-billed receipt",()=>{
    for(const d of [{output:last},{items:receipt("x").items.slice().reverse()},{charged:3},{raw:first}]) {
      expect(()=>decodeQuickReceipt({...receipt("x"),...d},"x",null,{parts,raw})).toThrow();
    }
  });
  it("coalesces a duplicate tab and keeps only scoped opaque metadata",async()=>{
    const [a,b,c]=await Promise.all(["a","a","b"].map(s=>bindQuickRequest(s,raw,parts)));
    expect(a.id).toEqual(b.id);expect(a.id).not.toEqual(c.id);
    expect(JSON.stringify(localStorage)).not.toContain("חוק");
  });
  it("routes each source independently and sends no classification for repeats",()=>{
    expect(parts.map(p=>quickHint(p)?.type)).toEqual(["basic_law","primary_legislation"]);
    expect(quickHint({text:"שם",kind:"ibid"})).toBeNull();
  });
});
