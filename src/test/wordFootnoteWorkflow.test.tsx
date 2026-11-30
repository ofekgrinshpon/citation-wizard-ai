import { bookEditionResult, editionRaw } from "./fixtures/bookEditionResult";
import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {beforeEach,describe,it,expect,vi} from 'vitest';
import {WordFootnoteWorkflow} from '../components/WordFootnoteWorkflow';
import {WordFootnotePane} from '../components/FootnotesSection';
const mocks=vi.hoisted(()=>({inspect:vi.fn(),embed:vi.fn(),check:vi.fn(),checkGroup:vi.fn(),run:vi.fn(),account:'a',project:'p'}));
vi.mock('@/lib/docxFootnoteRoundtrip',()=>({inspectDocxFootnotes:mocks.inspect,embedStyledFootnotes:mocks.embed,checkStyledFootnote:mocks.check,checkStyledFootnotes:mocks.checkGroup}));
vi.mock('@/lib/runCitation',()=>({runCitation:mocks.run}));
vi.mock('@/hooks/useAuth',()=>({useAuth:()=>({user:{id:mocks.account}})}));
vi.mock('@/hooks/useProjects',()=>({useProjects:()=>({currentProject:{id:mocks.project}})}));
vi.mock('@/lib/costTelemetry',()=>({newTelemetryBatch:()=>({}),sourceTelemetry:()=>({})}));
vi.mock('../components/CitationRequestStatusLink',()=>({CitationRequestStatusLink:({requestId}:any)=><span>{requestId}</span>}));
const text='explain; Author, Title (2020); ending';
const note=(value=text)=>({id:'42',text:value,editableRanges:[{start:0,end:value.length}],paragraphRanges:[{start:0,end:value.length}]});
async function upload(){const f=new File(['synthetic'],'paper.docx');Object.defineProperty(f,'arrayBuffer',{value:async()=>new ArrayBuffer(1)});fireEvent.change(screen.getByLabelText('מסמך DOCX'),{target:{files:[f]}});await screen.findByText('paper.docx');}
function select(start:number,end:number){const el=screen.getByLabelText('טקסט לסימון של הערה במיקום 1') as HTMLTextAreaElement;el.setSelectionRange(start,end);fireEvent.select(el);}
function protect(start:number,end:number){select(start,end);fireEvent.click(screen.getByRole('button',{name:/^(זה טקסט הסבר|שמור סימון הסבר)/}));}
function review(){fireEvent.click(screen.getByRole('button',{name:'המשך לבדיקת ההערות'}));}
function generate(){fireEvent.click(screen.getByRole('button',{name:/^בדוק \d+ מקורות$/}));}
async function result(){await waitFor(()=>expect(screen.getByLabelText('התיקון המוצע לאזכור 1')).toHaveValue('Corrected'));}
function approve(){fireEvent.click(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'}));}
function openCard(name:RegExp){const b=screen.getByRole('button',{name});if(b.getAttribute('aria-expanded')!=='true')fireEvent.click(b);}
function back(){fireEvent.click(screen.getByRole('button',{name:'חזרה לסימון דברי הסבר'}));}
function resetDocument(trigger='ביטול עבודה והתחלה מחדש'){
  fireEvent.click(screen.getByRole('button',{name:trigger}));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button',{name:'אפס מסמך'}));
}
beforeEach(()=>{vi.clearAllMocks();localStorage.clear();mocks.account='a';mocks.project='p';mocks.inspect.mockResolvedValue({notes:[note('Author, Title (2020)')],skippedNotes:[]});mocks.run.mockResolvedValue({citation:'Corrected',status:'valid',sourceType:'book'});mocks.embed.mockResolvedValue(new Uint8Array([1]));mocks.checkGroup.mockResolvedValue(null);mocks.check.mockResolvedValue(null);URL.createObjectURL=vi.fn(()=>'blob:test');URL.revokeObjectURL=vi.fn();vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});});
describe('Word default engine flow',()=>{
 it('makes no automatic calls and sends a full unmarked note to the SAME engine contract',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();expect(screen.getByRole('heading',{name:'סימון דברי הסבר'})).toBeVisible();expect(screen.getByRole('button',{name:/סימון דברי הסבר/})).toBeVisible();expect(mocks.run).not.toHaveBeenCalled();review();generate();await result();
  expect(mocks.run).toHaveBeenCalledTimes(1);expect(mocks.run.mock.calls[0][0]).toMatchObject({rawInput:'Author, Title (2020)',projectId:'p',useVerifiedStore:true});expect(localStorage.length).toBe(0);
 });
 it('offers review in the top document actions without bypassing the input edit guard or starting a request',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();
  const top=screen.getByRole('button',{name:'המשך לבדיקה'});
  expect(top).toBeEnabled();
  expect(screen.queryByRole('button',{name:'החלפת מסמך'})).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'ביטול עבודה והתחלה מחדש'})).toBeEnabled();
  fireEvent.click(screen.getByRole('button',{name:/עריכת קלט ·/}));
  fireEvent.click(top);
  expect(screen.getByRole('alert')).toHaveTextContent('שמרו או בטלו את עריכת הקלט');
  fireEvent.click(screen.getByRole('button',{name:'ביטול עריכת קלט'}));
  fireEvent.click(top);
  expect(screen.getByRole('heading',{name:'בדיקת תיקונים'})).toHaveFocus();
  expect(screen.getByRole('button',{name:'החלפת מסמך'})).toBeEnabled();
  expect(mocks.run).not.toHaveBeenCalled();
 });
 it('disables the top review action if the document has no editable notes',async()=>{
  mocks.inspect.mockResolvedValue({notes:[],skippedNotes:[]});
  render(<WordFootnoteWorkflow/>);await upload();
  expect(screen.getByRole('button',{name:'המשך לבדיקה'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'ביטול עבודה והתחלה מחדש'})).toBeEnabled();
 });
 it('excludes two protected spans, preserves offsets on approved export and invalidates edits',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note(text)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();protect(0,7);protect(30,text.length);fireEvent.click(screen.getByRole('button',{name:'המשך לבדיקה'}));generate();await result();
  expect(mocks.run.mock.calls[0][0].rawInput).toBe('; Author, Title (2020);');approve();
  expect(screen.getByLabelText('תצוגת הערה במיקום 1')).toHaveTextContent('explain; Corrected; ending');
  fireEvent.change(screen.getByLabelText('התיקון המוצע לאזכור 1'),{target:{value:'Edited'}});expect(screen.getByRole('button',{name:/המשך להורדה/})).toBeDisabled();expect(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'})).toBeDisabled();mocks.run.mockResolvedValueOnce({citation:'Edited',status:'valid',sourceType:'book'});fireEvent.click(screen.getByRole('button',{name:'בדוק שוב אזכור 1'}));await screen.findByLabelText('תצוגה מעוצבת לאזכור 1');expect(mocks.run.mock.calls[1][0].rawInput).toBe('Edited');approve();
  fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));await waitFor(()=>expect(mocks.embed).toHaveBeenCalledTimes(1));
  expect(mocks.embed.mock.calls[0][1]).toEqual([expect.objectContaining({id:'42',start:9,end:29,replacement:'Edited',approved:true})]);expect(mocks.embed.mock.calls[0][2]).toHaveLength(2);
 });
 it('one prefix protection excludes prose; removing or editing protection clears proposals and approval',async()=>{
  const value='explain Author';mocks.inspect.mockResolvedValue({notes:[note(value)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();protect(0,8);review();generate();await result();expect(mocks.run.mock.calls[0][0].rawInput).toBe('Author');approve();back();
  fireEvent.click(screen.getByRole('button',{name:'שינוי הסבר 1'}));protect(0,7);review();expect(screen.getByLabelText('התיקון המוצע לאזכור 1')).toHaveValue('');expect(screen.getByRole('button',{name:/המשך להורדה/})).toBeDisabled();generate();await result();expect(mocks.run.mock.calls[1][0].rawInput).toBe(' Author');approve();back();fireEvent.click(screen.getByRole('button',{name:'הסר הגנה 1'}));review();generate();await result();expect(mocks.run.mock.calls[2][0].rawInput).toBe(value);
 });
 it('entirely protected notes skip and overlaps cannot corrupt protection',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();protect(0,20);select(0,4);fireEvent.click(screen.getByRole('button',{name:/זה טקסט הסבר/}));expect(screen.getByRole('alert')).toHaveTextContent('חופפת');review();expect(screen.getByRole('button',{name:'אין הערות נוספות לבדיקה'})).toBeDisabled();expect(mocks.run).not.toHaveBeenCalled();
 });
 it('keeps mixed sources and separated candidate spans unresolved with no request',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note('A (2020); B (2021)')],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();expect(screen.getByText('דורש טיפול נוסף')).toBeInTheDocument();review();expect(mocks.run).not.toHaveBeenCalled();expect(screen.getByLabelText('תצוגת הערה במיקום 1')).toHaveTextContent('A (2020); B (2021)');
 });
 it('handles visually split runs without technical consent',async()=>{
  mocks.inspect.mockResolvedValue({notes:[{...note('Author Title'),editableRanges:[{start:0,end:6},{start:6,end:12}]}],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();review();expect(screen.queryByLabelText('אישור איחוד עיצוב באזכור 1')).not.toBeInTheDocument();generate();await result();approve();expect(screen.getByRole('button',{name:/המשך להורדה/})).toBeEnabled();
 });
 it('reviews one Israeli decision when a party name contains an incorporation year',async()=>{
  const input='ע״א 4628/93';
  const result='ע"א 4628/93 מדינת ישראל נ׳ אפרופים שיכון ויזום (1991) בע"מ, פ"ד מט(2) 265 (1995).';
  mocks.inspect.mockResolvedValue({notes:[note(input)],skippedNotes:[]});
  mocks.run.mockResolvedValue({citation:result,status:'valid',sourceType:'case_law_published'});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();
  await waitFor(()=>expect(screen.getByLabelText('התיקון המוצע לאזכור 1')).toHaveValue(result));
  expect(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'})).toBeEnabled();
  expect(screen.queryByText(/התוצאה עשויה לכלול כמה מקורות/)).not.toBeInTheDocument();
 });
 it('keeps an unsafe approved note unchanged while exporting another',async()=>{
  mocks.inspect.mockResolvedValue({notes:[{...note('Author, Title (2020)'),id:'42'},{...note('Other, Book (2021)'),id:'7'}],skippedNotes:[]});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(2));await waitFor(()=>expect(screen.getByRole('button',{name:/הערה במיקום 1 ·/})).toHaveAttribute('aria-expanded','true'));expect(screen.getByRole('button',{name:/הערה במיקום 2 ·/})).toHaveAttribute('aria-expanded','false');openCard(/הערה במיקום 1 ·/);await result();approve();openCard(/הערה במיקום 2 ·/);fireEvent.click(screen.getByRole('button',{name:'אשר תיקון לאזכור 2'}));
  mocks.checkGroup.mockImplementation(async(_s:any,patches:any[])=>patches[0].id==='42'?'unsafe':null);fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));await waitFor(()=>expect(mocks.embed).toHaveBeenCalledTimes(1));expect(mocks.embed.mock.calls[0][1].map((p:any)=>p.id)).toEqual(['7']);expect(await screen.findByText(/נשארו ללא שינוי כי לא ניתן היה לשמר/)).toBeInTheDocument();
 });
 it('blocks repeated clicks, reset prevents stale delivery and pending note cannot be resent',async()=>{
  let resolve!:(v:any)=>void;mocks.run.mockImplementation(()=>new Promise(r=>resolve=r));render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));fireEvent.click(screen.getByRole('button',{name:'הבדיקה מתבצעת…'}));expect(screen.getByRole('button',{name:'חזרה לסימון דברי הסבר'})).toBeDisabled();resetDocument();expect(mocks.run.mock.calls[0][0].isResultCurrent()).toBe(false);await upload();review();expect(screen.getByRole('button',{name:'אין הערות נוספות לבדיקה'})).toBeDisabled();await act(async()=>resolve({citation:'Late',status:'valid',sourceType:'book'}));expect(screen.queryByDisplayValue('Late')).not.toBeInTheDocument();
 });
 it('allows editing a known local rejection without automatically running the note again',async()=>{
  mocks.run.mockRejectedValueOnce({code:'INVALID_INPUT',localPreflightRejection:true,userMessage:'invalid before dispatch'});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();await screen.findByText('invalid before dispatch');
  back();openCard(/^הערה במיקום 1 ·/);
  expect(screen.getByRole('button',{name:/עריכת קלט/})).toBeEnabled();
  expect(screen.queryByText(/יש בקשה שטרם הושלמה/)).not.toBeInTheDocument();
  expect(mocks.run).toHaveBeenCalledTimes(1);
 });
 it('does not infer that a request was never sent from a missing request ID',async()=>{
  mocks.run.mockRejectedValueOnce({code:'INVALID_INPUT',userMessage:'unconfirmed dispatch'});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();await screen.findAllByText('unconfirmed dispatch');
  back();openCard(/^הערה במיקום 1 ·/);
  expect(screen.getByRole('button',{name:/עריכת קלט/})).toBeDisabled();
  expect(mocks.run).toHaveBeenCalledTimes(1);
 });
 it('keeps uncertain request locked after changing protection and reimport',async()=>{
  mocks.run.mockRejectedValue({requestId:'pending-123',userMessage:'uncertain'});render(<WordFootnoteWorkflow/>);await upload();review();generate();await screen.findAllByText('pending-123');back();protect(0,7);review();expect(screen.getByRole('button',{name:'אין הערות נוספות לבדיקה'})).toBeDisabled();resetDocument();await upload();review();expect(screen.getByRole('button',{name:'אין הערות נוספות לבדיקה'})).toBeDisabled();expect(mocks.run).toHaveBeenCalledTimes(1);
 });
 it('clears state on account change while request is in flight',async()=>{
  let resolve!:(v:any)=>void;mocks.run.mockImplementation(()=>new Promise(r=>resolve=r));const view=render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));mocks.account='other';view.rerender(<WordFootnoteWorkflow/>);await act(async()=>resolve({citation:'Late',status:'valid',sourceType:'book'}));expect(screen.queryByText('paper.docx')).not.toBeInTheDocument();expect(screen.queryByDisplayValue('Late')).not.toBeInTheDocument();
 });
 it('rejects an ambiguous multi-source engine result instead of allowing export',async()=>{
  mocks.run.mockResolvedValue({citation:'A (2020); B (2021)',status:'valid',sourceType:'book'});render(<WordFootnoteWorkflow/>);await upload();review();generate();await screen.findByText(/התוצאה עשויה לכלול כמה מקורות/);expect(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'})).toBeDisabled();expect(screen.getByLabelText('תצוגת הערה במיקום 1')).toHaveTextContent('Author, Title (2020)');
 });
 it('passes source override and has no free raw-input field that could resend protected text',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();review();fireEvent.change(screen.getByLabelText('סוג המקור לאזכור 1'),{target:{value:'article'}});generate();await result();expect(mocks.run.mock.calls[0][0].overrideType).toBe('article');expect(screen.queryByLabelText('נוסח לבדיקה חוזרת לאזכור 1')).not.toBeInTheDocument();
 });
 it('uses the shared foreign jurisdiction plan, preserves it through navigation and never persists document text',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();review();
  fireEvent.change(screen.getByLabelText('סוג המקור לאזכור 1'),{target:{value:'foreign_case_other'}});
  fireEvent.click(screen.getByRole('button',{name:'שינוי סיווג'}));fireEvent.click(screen.getByRole('button',{name:'הגדרות מתקדמות'}));
  const addJur=screen.queryByRole('button',{name:'הוספת תחום שיפוט (לא חובה לסוג מקור זה)'});if(addJur)fireEvent.click(addJur);
  fireEvent.change(screen.getByLabelText(/^תחום שיפוט/),{target:{value:'t2:united-kingdom'}});
  expect(mocks.run).not.toHaveBeenCalled();expect(localStorage.length).toBe(0);
  back();review();generate();await result();
  expect(mocks.run.mock.calls[0][0].manualChoice).toMatchObject({jurisdiction:'UK'});
  expect(mocks.run.mock.calls[0][0].rawInput).toBe('Author, Title (2020)');expect(localStorage.length).toBe(0);
 });

 it('does not submit existing unbound repeated citations or approve newly returned ones',async()=>{
  mocks.inspect.mockResolvedValueOnce({notes:[note('שם, בעמ׳ 12.')],skippedNotes:[]});
  render(<WordFootnoteWorkflow/>);await upload();expect(screen.getByText(/אין עדיין קישור מאומת/)).toBeInTheDocument();review();expect(mocks.run).not.toHaveBeenCalled();
  resetDocument();await upload();review();mocks.run.mockResolvedValue({citation:'Ibid.',status:'valid',sourceType:'book'});generate();
  await screen.findByText(/הפניה למקור קודם שלא קושר/);expect(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'})).toBeDisabled();
 });

 it('automatically maps and checks two complete sources around protected explanation with separate approvals',async()=>{
  const a='Brown v. Board of Education, 347 U.S. 483 (1954)',b='Roe v. Wade, 410 U.S. 113 (1973)',explanation=' protected explanation ';
  const value=a+explanation+b;mocks.inspect.mockResolvedValue({notes:[note(value)],skippedNotes:[]});mocks.run.mockImplementation(async({rawInput}:any)=>({citation:rawInput,status:'valid',sourceType:'book'}));
  render(<WordFootnoteWorkflow/>);await upload();protect(a.length,a.length+explanation.length);review();
  expect(screen.getByText(/מתוכננות עד 2 בקשות למקורות מתוך 1 הערות/)).toBeInTheDocument();generate();
  await waitFor(()=>expect(screen.getByLabelText('התיקון המוצע לאזכור 251')).toHaveValue(b));expect(mocks.run.mock.calls.map(c=>c[0].rawInput)).toEqual([a,b]);
  approve();expect(screen.getByRole('button',{name:/המשך להורדה · 1 אושרו/})).toBeEnabled();
  fireEvent.click(screen.getByRole('button',{name:'אשר תיקון לאזכור 251'}));fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));
  await waitFor(()=>expect(mocks.embed).toHaveBeenCalled());expect(mocks.embed.mock.calls[0][1]).toHaveLength(2);expect(mocks.embed.mock.calls[0][1].map((p:any)=>[p.start,p.end])).toEqual([[0,a.length],[a.length+explanation.length,value.length]]);
 });
 it('displays repeated forms before approval and invalidates downstream approval when earlier effective content changes',async()=>{
  const a='Brown v. Board of Education, 347 U.S. 483 (1954)';const notes=[{...note(a),id:'42'},{...note(a),id:'7'}];
  mocks.inspect.mockResolvedValue({notes,documentOrder:[{id:'42',number:10},{id:'7',number:11}],skippedNotes:[]});mocks.run.mockImplementation(async({rawInput}:any)=>({citation:rawInput,status:'valid',sourceType:'book'}));
  render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(2));await waitFor(()=>expect(screen.getByRole('button',{name:'הצע אזכורים חוזרים לבדיקה'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'הצע אזכורים חוזרים לבדיקה'}));openCard(/הערת שוליים 11 ·/);expect(screen.getByLabelText('התיקון המוצע לאזכור 2')).toHaveValue('שם.');
  fireEvent.click(screen.getByRole('button',{name:'אשר תיקון לאזכור 2'}));expect(screen.getByLabelText('תצוגת הערה 11')).toHaveTextContent('שם.');
  openCard(/הערת שוליים 10 ·/);fireEvent.change(screen.getByLabelText('התיקון המוצע לאזכור 1'),{target:{value:'Changed source'}});
  openCard(/הערת שוליים 11 ·/);expect(screen.getByLabelText('התיקון המוצע לאזכור 2')).toHaveValue(a);expect(screen.getByRole('button',{name:/המשך להורדה/})).toBeDisabled();
 });
 it('lists 39 notes in document order across both steps without dispatch, including skipped and unresolved numbering',async()=>{
  const order=Array.from({length:39},(_,i)=>({id:String(900-i*7),number:i===2?null:i+20}));
  const notes=order.filter((_,i)=>i!==1&&i!==29).map(x=>({...note('Repeated source (2020)'),id:x.id}));
  mocks.inspect.mockResolvedValue({notes,documentOrder:order,skippedNotes:[{id:order[1].id,reason:'מבנה לא נתמך'},{id:order[29].id,reason:'לא ניתן לערוך'}],skippedCount:2});
  render(<WordFootnoteWorkflow/>);await upload();const list=screen.getByRole('list',{name:'רשימת הערות שוליים'});expect(within(list).getAllByRole('listitem')).toHaveLength(39);expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('הערת שוליים 21');expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('נשארת ללא שינוי');expect(within(list).getAllByRole('listitem')[2]).toHaveTextContent('מספר Word לא ידוע');
  const first=within(list).getByRole('button',{name:/הערת שוליים 20 ·/});expect(first).toHaveAttribute('aria-expanded','false');fireEvent.click(first);expect(first).toHaveAttribute('aria-expanded','true');expect(screen.getByLabelText('טקסט לסימון של הערה 20')).toHaveValue('Repeated source (2020)');fireEvent.click(first);expect(mocks.run).not.toHaveBeenCalled();review();expect(within(screen.getByRole('list',{name:'רשימת הערות שוליים'})).getAllByRole('listitem')).toHaveLength(39);fireEvent.click(screen.getByRole('button',{name:/הערת שוליים 58 ·/}));expect(screen.getByRole('button',{name:'בדוק אזכור 37'})).toBeInTheDocument();expect(mocks.run).not.toHaveBeenCalled();
 });
 it('checks only the chosen note and leaves another card untouched',async()=>{
  mocks.inspect.mockResolvedValue({notes:[{...note('First (2020)'),id:'70'},{...note('Second (2021)'),id:'3'}],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();review();fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 2 ·/}));fireEvent.click(screen.getByRole('button',{name:'בדוק אזכור 2'}));await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));expect(mocks.run.mock.calls[0][0].rawInput).toBe('Second (2021)');expect(await screen.findByLabelText('התיקון המוצע לאזכור 2')).toHaveValue('Corrected');fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 1 ·/}));expect(screen.getByLabelText('התיקון המוצע לאזכור 1')).toHaveValue('');
 });
 it('stops a sequential batch after the in-flight request without dispatching later notes',async()=>{
  let resolve!:(v:any)=>void;mocks.run.mockImplementation(()=>new Promise(r=>resolve=r));mocks.inspect.mockResolvedValue({notes:[{...note('First (2020)'),id:'70'},{...note('Second (2021)'),id:'3'}],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));expect(screen.getByText(/בודקים מקור 1 מתוך 2/)).toBeInTheDocument();fireEvent.click(screen.getByRole('button',{name:'עצור שליחת בקשות נוספות'}));expect(screen.getByText(/העצירה מתבצעת/)).toBeInTheDocument();await act(async()=>resolve({citation:'First',status:'valid',sourceType:'book'}));await screen.findByText(/הבדיקה נעצרה; בקשות נוספות/);expect(mocks.run).toHaveBeenCalledTimes(1);
 });
 it('does not call the provider for a refused link crossing and keeps the session usable',async()=>{
  mocks.check.mockResolvedValueOnce('האזכור חוצה בין קישורים');render(<WordFootnoteWorkflow/>);await upload();review();generate();await screen.findByText(/לא ניתן לשמור את עיצוב האזכור בבטחה/);expect(screen.getByText('הסיבה: האזכור חוצה בין קישורים.')).toBeInTheDocument();expect(mocks.run).not.toHaveBeenCalled();expect(screen.getByRole('button',{name:'חזרה לסימון דברי הסבר'})).toBeEnabled();back();expect(screen.getByLabelText('טקסט לסימון של הערה במיקום 1')).toHaveValue('Author, Title (2020)');
 });
 it('stops while a local preflight is pending before sending any request',async()=>{
  let resolve!:(v:any)=>void;mocks.check.mockImplementation(()=>new Promise(r=>resolve=r));render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.check).toHaveBeenCalledTimes(1));fireEvent.click(screen.getByRole('button',{name:'עצור שליחת בקשות נוספות'}));await act(async()=>resolve(null));await screen.findByText(/הבדיקה נעצרה; בקשות נוספות/);expect(mocks.run).not.toHaveBeenCalled();
 });
 it('keeps explanations isolated when two note cards are open',async()=>{
  mocks.inspect.mockResolvedValue({notes:[{...note('Alpha first (2020)'),id:'81'},{...note('Beta second (2021)'),id:'4'}],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 1 ·/}));fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 2 ·/}));
  const first=screen.getByLabelText('טקסט לסימון של הערה במיקום 1') as HTMLTextAreaElement;first.setSelectionRange(0,5);fireEvent.select(first);fireEvent.click(screen.getByRole('button',{name:/סמן הסבר · הערה במיקום 1/}));
  const second=screen.getByLabelText('טקסט לסימון של הערה במיקום 2') as HTMLTextAreaElement;second.setSelectionRange(0,4);fireEvent.select(second);fireEvent.click(screen.getByRole('button',{name:/סמן הסבר · הערה במיקום 2/}));expect(screen.getByText('הסבר מוגן: Alpha')).toBeInTheDocument();expect(screen.getByText('הסבר מוגן: Beta')).toBeInTheDocument();expect(mocks.run).not.toHaveBeenCalled();
 });
 it('clears a pending selection when a native range crosses two notes',async()=>{
  mocks.inspect.mockResolvedValue({notes:[{...note('First text (2020)'),id:'9'},{...note('First text (2020)'),id:'2'}],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 1 ·/}));fireEvent.click(screen.getByRole('button',{name:/הערה במיקום 2 ·/}));
  const field=screen.getByLabelText('טקסט לסימון של הערה במיקום 1') as HTMLTextAreaElement;field.setSelectionRange(0,5);fireEvent.select(field);const button=screen.getByRole('button',{name:/סמן הסבר · הערה במיקום 1/});expect(button).toBeEnabled();
  const first=screen.getByRole('group',{name:'טקסט הערה במיקום 1 עם הסימונים'}),second=screen.getByRole('group',{name:'טקסט הערה במיקום 2 עם הסימונים'});const range=document.createRange();range.setStart(first.querySelector('mark')!.firstChild!,0);range.setEnd(second.querySelector('mark')!.firstChild!,3);const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);fireEvent(document,new Event('selectionchange'));expect(button).toBeDisabled();selection.removeAllRanges();
 });
 it('offers an exact-offset two-tap alternative without native text selection',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();fireEvent.click(screen.getByText('סימון בלחיצות — גם בנייד'));fireEvent.click(screen.getByRole('button',{name:'מילה 1: Author,'}));fireEvent.click(screen.getByRole('button',{name:'מילה 2: Title'}));
  expect(screen.getByText('הקטע שנבחר:',{exact:true}).parentElement).toHaveTextContent('Author, Title');fireEvent.click(screen.getByRole('button',{name:'זה טקסט הסבר — לא לשנות'}));
  expect(screen.getByText('הסבר מוגן: Author, Title')).toBeInTheDocument();
 });

});

it('shows preserved-navigation field update guidance without making provider calls',async()=>{
 const warning='תוכן העניינים והפניות העמוד נשמרו ללא חישוב מחדש. לאחר התיקון יש לעדכן שדות ולבדוק עימוד ב-Word.';
 mocks.inspect.mockResolvedValue({notes:[note()],skippedNotes:[],warnings:[warning]});
 render(<WordFootnoteWorkflow/>);await upload();expect(screen.getByText(warning)).toBeInTheDocument();
 expect(screen.getByText(/שדות בתוך הערות/)).toBeInTheDocument();expect(mocks.run).not.toHaveBeenCalled();
});
describe('Word review choices and editing',()=>{
 it('an Israeli ruling list shows buttons; a choice sends exactly one new check for that ruling',async()=>{
  const options=[{label:'ע"פ 1/10 זדורוב נ\' מדינת ישראל (2015)',selection:'ע"פ 1/10 זדורוב נ\' מדינת ישראל (2015) <!--DATA:x-->'},{label:'דנ"פ 2/16 זדורוב נ\' מדינת ישראל (2016)',selection:'דנ"פ 2/16 זדורוב נ\' מדינת ישראל (2016) <!--DATA:y-->'}];
  mocks.run.mockResolvedValueOnce({citation:'',status:'warning',sourceType:'case_law_database',warningMsg:'נמצאו כמה פסקי דין אפשריים. בחרו את פסק הדין הנכון.',retryChoice:{kind:'israeli',options}});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();
  const second=await screen.findByRole('button',{name:/דנ"פ 2\/16/});
  mocks.run.mockResolvedValueOnce({citation:'Corrected',status:'valid',sourceType:'case_law_database'});
  fireEvent.click(second);await result();
  expect(mocks.run).toHaveBeenCalledTimes(2);expect(mocks.run.mock.calls[1][0]).toMatchObject({rawInput:options[1].selection,resultSelection:true,useVerifiedStore:false});
 });
 it('rulings from two countries: choosing England re-checks once with England chosen',async()=>{
  mocks.run.mockResolvedValueOnce({citation:'',status:'warning',sourceType:'foreign_case_other',warningMsg:'נדרשת בחירה בין כמה פסקי דין',retryChoice:{kind:'country',countries:[{country:'uk',options:[{label:'Donoghue v Stevenson [1932] UKHL 100',url:'https://www.bailii.org/x'}]},{country:'us',options:[{label:'Donoghue (US page)',url:'https://example.edu/y'}]}]}});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();
  const uk=await screen.findByRole('button',{name:'פסק דין מאנגליה'});
  fireEvent.click(uk);await result();
  expect(mocks.run).toHaveBeenCalledTimes(2);expect(mocks.run.mock.calls[1][0].manualChoice).toMatchObject({jurisdiction:'UK'});
 });
 it('the text to check can be edited and the empty proposal can be typed, then re-checked',async()=>{
  mocks.run.mockResolvedValueOnce({citation:'',status:'warning',sourceType:'book',warningMsg:'x'});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));
  const output=await screen.findByLabelText('התיקון המוצע לאזכור 1');await waitFor(()=>expect(output).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'✎ עריכת הנוסח לבדיקה'}));
  fireEvent.change(screen.getByLabelText('הנוסח לבדיקה לאזכור 1'),{target:{value:'Author, Better Title (2020)'}});
  mocks.run.mockResolvedValueOnce({citation:'Corrected',status:'valid',sourceType:'book'});
  fireEvent.click(screen.getByRole('button',{name:'בדוק את הנוסח הזה'}));await result();
  expect(mocks.run.mock.calls[1][0].rawInput).toBe('Author, Better Title (2020)');
 });
 it('Israeli case proposals offer the party check, which turns green when confirmed',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note('Author, Title (2020)'),{...note('Other, Title (2021)'),id:'7'}],skippedNotes:[]});
  mocks.run.mockResolvedValueOnce({citation:'ע"א 1/20 כהן נ\' לוי (2020)',status:'valid',sourceType:'case_law_database'});
  render(<WordFootnoteWorkflow/>);await upload();review();generate();
  fireEvent.click(await screen.findByRole('button',{name:'👤 לחץ לבדיקת צדדים'}));
  fireEvent.click(screen.getByRole('button',{name:'✓ שמות הצדדים תקינים'}));
  expect(screen.getByRole('button',{name:'✓ שמות הצדדים תקינים'})).toBeInTheDocument();
  openCard(/הערה במיקום 2 ·/);
  expect(screen.queryByRole('button',{name:'✓ שמות הצדדים תקינים'})).not.toBeInTheDocument();
  openCard(/הערה במיקום 1 ·/);
  expect(screen.getByRole('button',{name:'✓ שמות הצדדים תקינים'})).toBeInTheDocument();
  expect(mocks.run).toHaveBeenCalledTimes(2);
 });
});

describe('Word preflight input editing',()=>{
 it('edits an unresolved note, checks only on request and replaces original span only after approval',async()=>{
  const value='First (2020); Second (2021)';mocks.inspect.mockResolvedValue({notes:[note(value)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();
  fireEvent.click(screen.getByRole('button',{name:/עריכת קלט ·/}));fireEvent.change(screen.getByLabelText(/קלט לבדיקה ·/),{target:{value:'First (2020)'}});fireEvent.click(screen.getByRole('button',{name:'שמור קלט'}));
  expect(mocks.run).not.toHaveBeenCalled();review();generate();await result();expect(mocks.run.mock.calls[0][0].rawInput).toBe('First (2020)');expect(screen.getByLabelText('תצוגת הערה במיקום 1')).toHaveTextContent(value);
  approve();fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));await waitFor(()=>expect(mocks.embed).toHaveBeenCalled());expect(mocks.embed.mock.calls[0][1][0]).toMatchObject({originalText:value,start:0,end:value.length,replacement:'Corrected'});
 });
 it('cancel preserves original, restoring clears approvals and repeated saves send nothing',async()=>{
  render(<WordFootnoteWorkflow/>);await upload();fireEvent.click(screen.getByRole('button',{name:/עריכת קלט ·/}));fireEvent.change(screen.getByLabelText(/קלט לבדיקה ·/),{target:{value:'Changed'}});fireEvent.click(screen.getByRole('button',{name:'ביטול עריכת קלט'}));
  fireEvent.click(screen.getByRole('button',{name:/עריכת קלט ·/}));expect(screen.getByLabelText(/קלט לבדיקה ·/)).toHaveValue('Author, Title (2020)');fireEvent.change(screen.getByLabelText(/קלט לבדיקה ·/),{target:{value:'Changed'}});fireEvent.click(screen.getByRole('button',{name:'שמור קלט'}));review();generate();await result();approve();back();fireEvent.click(screen.getByRole('button',{name:/חזרה לקלט המקורי ·/}));review();expect(screen.getByRole('button',{name:/המשך להורדה/})).toBeDisabled();expect(mocks.run).toHaveBeenCalledTimes(1);
 });
});

describe('inline edited note protection',()=>{
 const original='ס׳ 2 לחוק הגנת הצרכן, זו דוגמא לדברי הסבר שצריך לסמן.';
 const explanation='זו דוגמא לדברי הסבר שצריך לסמן.';
 function edit(value:string){fireEvent.click(screen.getByRole('button',{name:/עריכת קלט ·/}));fireEvent.change(screen.getByLabelText(/קלט לבדיקה ·/),{target:{value}});fireEvent.click(screen.getByRole('button',{name:'שמור קלט'}));}
 it.each(['3','12345'])('edits section to %s, selects explanation, reviews and exports original coordinates',async(section)=>{
  mocks.inspect.mockResolvedValue({notes:[note(original)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();
  const edited=original.replace('2',section);edit(edited);
  expect(screen.getByRole('group',{name:'טקסט הערה במיקום 1 עם הסימונים'})).toHaveTextContent(edited);
  expect(mocks.run).not.toHaveBeenCalled();
  protect(edited.indexOf(explanation),edited.length);
  expect(screen.getByText(`הסבר מוגן: ${explanation}`)).toBeInTheDocument();
  review();generate();await result();
  expect(mocks.run.mock.calls[0][0].rawInput).toContain(`ס׳ ${section} לחוק הגנת הצרכן`);
  expect(mocks.run.mock.calls[0][0].rawInput).not.toContain(explanation);
  approve();expect(screen.getByLabelText('תצוגת הערה במיקום 1')).toHaveTextContent(`Corrected, ${explanation}`);
  fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));
  await waitFor(()=>expect(mocks.embed).toHaveBeenCalledTimes(1));
  expect(mocks.embed.mock.calls[0][1][0]).toMatchObject({originalText:original,start:0,end:original.indexOf(','),replacement:'Corrected'});
  expect(mocks.embed.mock.calls[0][2][0]).toMatchObject({start:original.indexOf(explanation),end:original.length});
 });
 it('preserves earlier protection through length shifts, cancel and reset; fails closed on changing protected text',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note(original)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();protect(original.indexOf(explanation),original.length);
  edit(original.replace('2','12345'));expect(screen.getByText(`הסבר מוגן: ${explanation}`)).toBeInTheDocument();
  edit(original.replace('2','12345').replace('דוגמא','שינוי'));
  expect(screen.getByRole('alert')).toHaveTextContent('העריכה משנה הסבר מוגן');expect(mocks.run).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'ביטול עריכת קלט'}));
  expect(screen.getByRole('group',{name:'טקסט הערה במיקום 1 עם הסימונים'})).toHaveTextContent(original.replace('2','12345'));
  fireEvent.click(screen.getByRole('button',{name:/חזרה לקלט המקורי ·/}));
  expect(screen.getByRole('group',{name:'טקסט הערה במיקום 1 עם הסימונים'})).toHaveTextContent(original);
  expect(screen.getByText(`הסבר מוגן: ${explanation}`)).toBeInTheDocument();
 });
 it('does not allow changed text to masquerade as preserved explanation',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note(original)],skippedNotes:[]});render(<WordFootnoteWorkflow/>);await upload();edit(original.replace('2','12345'));
  select(3,8);expect(screen.getByRole('button',{name:'זה טקסט הסבר — לא לשנות'})).toBeDisabled();expect(screen.getByRole('alert')).toHaveTextContent('אפשר להגן רק');
 });
});

describe('Word edition choice',()=>{
 it('selects from existing records, retaining protected explanation and style preflight',async()=>{
  const prefix='Explanation. ';const value=prefix+editionRaw;
  mocks.inspect.mockResolvedValue({notes:[note(value)],skippedNotes:[]});mocks.run.mockResolvedValue(bookEditionResult());
  render(<WordFootnoteWorkflow/>);await upload();protect(0,prefix.length);review();generate();
  const choice=await screen.findByRole('button',{name:'1993'});expect(screen.getByRole('button',{name:'אשר תיקון לאזכור 1'})).toBeDisabled();
  fireEvent.click(choice);fireEvent.click(choice);
  await waitFor(()=>expect((screen.getByLabelText('התיקון המוצע לאזכור 1') as HTMLTextAreaElement).value).toContain('1993'));
  expect(mocks.run).toHaveBeenCalledTimes(1);expect(mocks.check.mock.calls.at(-1)?.[2]).toEqual([expect.objectContaining({start:0,end:prefix.length})]);
  approve();fireEvent.click(screen.getByRole('button',{name:/המשך להורדה/}));fireEvent.click(screen.getByRole('button',{name:/הורדת עותק מתוקן/}));
  await waitFor(()=>expect(mocks.embed).toHaveBeenCalledTimes(1));expect(mocks.embed.mock.calls[0][1]).toEqual([expect.objectContaining({start:prefix.length,replacement:expect.stringContaining('1993')})]);
 });
 it('can leave year missing locally',async()=>{
  mocks.inspect.mockResolvedValue({notes:[note(editionRaw)],skippedNotes:[]});mocks.run.mockResolvedValue(bookEditionResult());render(<WordFootnoteWorkflow/>);await upload();review();generate();
  fireEvent.click(await screen.findByRole('button',{name:/להשאיר את השנה חסרה/}));await waitFor(()=>expect(screen.queryByRole('group',{name:'בחירת מהדורת הספר'})).not.toBeInTheDocument());expect(mocks.run).toHaveBeenCalledTimes(1);
 });
});

describe('persistent Word tab',()=>{
 it('continues the in-flight check while hidden and preserves the same document, approved edits and scroll',async()=>{
  let done!:(v:any)=>void;mocks.run.mockImplementationOnce(()=>new Promise(r=>done=r));
  const tree=(active:boolean)=><><button>אזכור מהיר</button><WordFootnotePane active={active}/></>;
  const {rerender}=render(tree(true)); await upload(); review(); generate();
  await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));
  const input=screen.getByLabelText('מסמך DOCX');
  const pane=input.closest('section')!.parentElement!.parentElement!;
  pane.scrollTop=240;fireEvent.scroll(pane);
  rerender(tree(false));
  expect(screen.queryByRole('region',{name:'תיקון הערות שוליים במסמך Word'})).not.toBeInTheDocument();
  expect(mocks.run.mock.calls[0][0].isResultCurrent()).toBe(true);
  await act(async()=>done({citation:'Corrected',status:'valid',sourceType:'book'}));
  pane.scrollTop=0;
  rerender(tree(true));await result();expect(pane.scrollTop).toBe(240);approve();
  rerender(tree(false));rerender(tree(true));
  expect(screen.getByLabelText('מסמך DOCX')).toBe(input);
  expect(screen.getByRole('button',{name:/המשך להורדה · 1 אושרו/})).toBeEnabled();
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(localStorage.length).toBe(0);expect(sessionStorage.length).toBe(0);
 });
 it('requires confirmation and discards a late result without sending the rest of the batch',async()=>{
  let done!:(v:any)=>void;mocks.run.mockImplementationOnce(()=>new Promise(r=>done=r));
  mocks.inspect.mockResolvedValueOnce({notes:[note('First (2020)'),{...note('Second (2021)'),id:'7'}],skippedNotes:[]});
  render(<WordFootnotePane active/>);await upload();review();generate();
  await waitFor(()=>expect(mocks.run).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button',{name:'בטל בדיקה ואפס מסמך'}));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button',{name:'המשך בעבודה'}));
  expect(mocks.run.mock.calls[0][0].isResultCurrent()).toBe(true);
  resetDocument('בטל בדיקה ואפס מסמך');
  expect(mocks.run.mock.calls[0][0].isResultCurrent()).toBe(false);
  expect(screen.queryByText('paper.docx')).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'בחירת מסמך Word'})).toBeEnabled();
  await upload();review();await act(async()=>done({citation:'Late',status:'valid',sourceType:'book'}));
  expect(screen.queryByDisplayValue('Late')).not.toBeInTheDocument();
  expect(mocks.run).toHaveBeenCalledTimes(1);
  generate();await result();expect(mocks.run).toHaveBeenCalledTimes(2);
 });
 it('registers the native reload warning only while a document is open, including in a hidden tab',async()=>{
  const {rerender}=render(<WordFootnotePane active/>);
  const warns=()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;};
  expect(warns()).toBe(false);
  await upload();expect(warns()).toBe(true);
  rerender(<WordFootnotePane active={false}/>);expect(warns()).toBe(true);
  rerender(<WordFootnotePane active/>);resetDocument();expect(warns()).toBe(false);
 });
});

it.each([["iPhone", 20, false], ["Windows", 50, true]])(
  "%s uses the displayed size limit before reading a document", async (device, cap, allowed) => {
    const spy = vi.spyOn(navigator, "userAgent", "get").mockReturnValue(device);
    try {
      render(<WordFootnoteWorkflow />);
      expect(screen.getByText(new RegExp(`עד ${cap} MB`))).toBeVisible();
      const file = new File(["synthetic"], "larger.docx");
      const read = vi.fn(async () => new ArrayBuffer(1));
      Object.defineProperties(file, { size: { value: 21 * 1048576 }, arrayBuffer: { value: read } });
      fireEvent.change(screen.getByLabelText("מסמך DOCX"), { target: { files: [file] } });
      if (allowed) {
        await screen.findByText("larger.docx");
        expect(read).toHaveBeenCalledOnce();
      } else {
        expect(screen.getByRole("alert")).toHaveTextContent("20 MB");
        expect(read).not.toHaveBeenCalled();
      }
    } finally { spy.mockRestore(); }
  },
);
