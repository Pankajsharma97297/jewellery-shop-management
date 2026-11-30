"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import Image from "next/image";
import ProductImage from "./product-image";

export type CounterProduct = { id:string;name:string;product_type?:string;category:string;purity:string;gross_weight:number;net_weight:number;stock_qty:number;sale_price:number;image_url?:string|null;barcode?:string|null;making_charge?:number;wastage?:number;gst_rate?:number|null;is_active?:boolean };
export type CounterCustomer = { id:string;name:string;phone:string;address?:string;gst_number?:string };
export type CounterItem = { product_id:string;name:string;category:string;purity:string;gross_weight:number;net_weight:number;rate:number;making:number;wastage:number;qty:number;stock_qty:number };
const cash=(n:number)=>`₹${(Number(n)||0).toLocaleString("en-IN",{maximumFractionDigits:2})}`;
export default function BillingCounter(p: {
  products: CounterProduct[];
  customers: CounterCustomer[];
  items: CounterItem[];
  setItems: Dispatch<SetStateAction<CounterItem[]>>;
  customerId: string;
  selectCustomer: (id: string) => void;
  customerName: string;
  phone: string;
  address: string;
  gst: string;
  currentDate: Date | null;
  query: string;
  setQuery: (value: string) => void;
  category: string;
  setCategory: (value: string) => void;
  search: string;
  setSearch: (value: string) => void;
  discount: number;
  setDiscount: (value: number) => void;
  taxRate: string;
  setTaxRate: (value: string) => void;
  making: number;
  wastage: number;
  subtotal: number;
  tax: number;
  total: number;
  payment: string;
  setPayment: (value: string) => void;
  received: number;
  setReceived: (value: number) => void;
  invoicePrefix: string;
  editingInvoice: string | null;
  onCancelEdit: () => void;
  onNewCustomer: () => void;
  onNewBill: () => void;
  onSave: () => void;
  onPrint: () => void;
  onNotice: (message: string) => void;
}) {
 const results=p.customers.filter(c=>!p.query||`${c.name} ${c.phone??""}`.toLowerCase().includes(p.query.toLowerCase()));
 const products=p.products.filter(x=>x.is_active!==false&&x.stock_qty>0&&(p.category==="All"||x.product_type?.toLowerCase()===p.category.toLowerCase()||x.category.toLowerCase()===p.category.toLowerCase()||(["Chains","Rings","Earrings"].includes(p.category)&&x.name.toLowerCase().includes(p.category.toLowerCase())))&&`${x.name} ${x.product_type??""} ${x.category} ${x.purity} ${x.barcode??""}`.toLowerCase().includes(p.search.toLowerCase()));
 const add=(x:CounterProduct)=>{const old=p.items.find(i=>i.product_id===x.id);if(old){if(old.qty>=x.stock_qty)return p.onNotice("Available stock limit reached");p.setItems(v=>v.map(i=>i.product_id===x.id?{...i,qty:i.qty+1}:i));return}p.setItems(v=>[...v,{product_id:x.id,name:x.name,category:x.category,purity:x.purity,gross_weight:Number(x.gross_weight),net_weight:Number(x.net_weight),rate:x.net_weight?Math.round(x.sale_price/x.net_weight):x.sale_price,making:Number(x.making_charge??0),wastage:Number(x.wastage??0),qty:1,stock_qty:x.stock_qty}]);};
 const [selected,setSelected]=useState(-1);
 const [editingItemIndex,setEditingItemIndex]=useState<number|null>(null);
 const edit=()=>{if(!p.items[selected])return p.onNotice("Select a bill item first");setEditingItemIndex(selected)};
 return <div className="counter-screen">
  {p.editingInvoice&&<div className="billing-edit-banner"><b>Editing saved invoice {p.editingInvoice}</b><span>Stock and balances update only after you save.</span><button type="button" onClick={p.onCancelEdit}>Cancel edit</button></div>}
  <div className="counter-grid">
   <section className="counter-products"><div className="counter-search"><input placeholder="⌕  Search jewellery… (Gold, Diamond, Pendant etc.)" value={p.search} onChange={e=>p.setSearch(e.target.value)}/><button title="Scan barcode" onClick={()=>{const v=window.prompt("Scan or enter barcode");if(v)p.setSearch(v)}}>▥</button></div><div className="category-filters">{["All","Gold","Diamond","Silver","Chains","Rings","Earrings"].map(c=><button className={p.category===c?"selected":""} key={c} onClick={()=>p.setCategory(c)}>{c}</button>)}</div><div className="counter-product-grid">{products.map(x=><button className="counter-product" key={x.id} onClick={()=>add(x)}><span className="counter-product-image"><ProductImage src={x.image_url} alt={x.name} width={180} height={115} className="counter-product-thumb"/></span><b>{x.name}</b><strong>{cash(x.sale_price)}</strong><small>{x.purity} · {x.net_weight}g · {x.stock_qty} in stock</small></button>)}</div>{!products.length&&<div className="counter-empty">No in stock products found.<br/>Add products in Inventory.</div>}</section>
   <section className="counter-bill">
    <div className="counter-bill-head"><span>#</span><span>Item</span><span>Qty</span><span>Rate</span><span>Amount</span></div>
    <div className="counter-lines">
     {p.items.map((x, i) => (
      <div className={selected === i ? "counter-line selected" : "counter-line"} key={`${x.product_id}-${i}`} onClick={() => {setSelected(i);setEditingItemIndex(null)}}>
       <span>{i + 1}</span>
       <b>{x.name}<small>{x.net_weight}g · {x.purity}</small></b>
       <input aria-label="Quantity" type="number" min="1" max={x.stock_qty} value={x.qty} onClick={e => e.stopPropagation()} onChange={e => p.setItems(v => v.map((item, j) => j === i ? { ...item, qty: Math.min(item.stock_qty, Math.max(1, Number(e.target.value))) } : item))} />
       <input aria-label="Rate per gram" type="number" value={x.rate} onClick={e => e.stopPropagation()} onChange={e => p.setItems(v => v.map((item, j) => j === i ? { ...item, rate: Number(e.target.value) } : item))} />
       <strong>{cash((x.rate * x.net_weight + x.making + x.wastage) * x.qty)}</strong>
      </div>
     ))}
     {!p.items.length && <div className="counter-empty">Select jewellery to start a bill</div>}
    </div>
    <div className="counter-controls">
     <button onClick={() => {p.setItems(v => v.filter((_, i) => i !== selected));setEditingItemIndex(null);setSelected(-1)}}>▤ &nbsp;Remove</button>
     <button onClick={edit}>✎ &nbsp;Edit item details</button>
     <button onClick={() => { const n = window.prompt("Discount in ₹", String(p.discount)); if (n !== null) p.setDiscount(Math.max(0, Number(n))); }}>% &nbsp;Discount</button>
    </div>
    {editingItemIndex!==null&&p.items[editingItemIndex]&&<div className="counter-item-editor">
     <b>Edit {p.items[editingItemIndex].name}</b>
     <label>Purity<input value={p.items[editingItemIndex].purity} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,purity:e.target.value}:item))}/></label>
     <label>Gross weight (g)<input type="number" min="0" step="0.001" value={p.items[editingItemIndex].gross_weight} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,gross_weight:Number(e.target.value)}:item))}/></label>
     <label>Net weight (g)<input type="number" min="0" step="0.001" value={p.items[editingItemIndex].net_weight} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,net_weight:Number(e.target.value)}:item))}/></label>
     <label>Rate per gram<input type="number" min="0" step="0.01" value={p.items[editingItemIndex].rate} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,rate:Number(e.target.value)}:item))}/></label>
     <label>Making charge<input type="number" min="0" step="0.01" value={p.items[editingItemIndex].making} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,making:Number(e.target.value)}:item))}/></label>
     <label>Wastage charge<input type="number" min="0" step="0.01" value={p.items[editingItemIndex].wastage} onChange={e=>p.setItems(v=>v.map((item,i)=>i===editingItemIndex?{...item,wastage:Number(e.target.value)}:item))}/></label>
     <button type="button" className="text-btn" onClick={()=>setEditingItemIndex(null)}>Done</button>
    </div>}
    <div className="counter-totals">
     <div><span>Subtotal</span><b>{cash(p.subtotal)}</b></div>
     <div><span>Discount</span><b className="discount-value">− {cash(p.discount)}</b></div>
     <div><span>Making Charges</span><b>{cash(p.making)}</b></div>
     <div>
      <span>GST ({p.taxRate || "0"}%)
       <input aria-label="GST rate" type="number" min="0" max="100" step="0.01" value={p.taxRate} onChange={e => p.setTaxRate(e.target.value)} />
      </span>
      <b className="gst-value">{cash(p.tax)}</b>
     </div>
     <div className="counter-grand"><span>Total Amount</span><b>{cash(p.total)}</b></div>
    </div>
   </section>
   <aside className="counter-preview">
    <div className="preview-paper">
     <div className="preview-brand">
      <Image src="/naveen-jewellers-logo.png" alt="Naveen Jewellers" width={2206} height={713} style={{ width: 76, height: "auto" }} />
      <strong>नवीन ज्वेलर्स</strong>
      <span>रतलामी सोने, चांदी के फैन्सी आभूषणों के निर्माता एवं विक्रेता</span>
      <small>C1/31 आवास नगर, देवास (म.प्र.)</small>
     </div>
     <div className="preview-meta">
      <span>Invoice No: {p.editingInvoice ?? `${p.invoicePrefix} · assigned on save`}</span>
      <span>{p.currentDate?.toLocaleDateString("en-IN")}</span>
     </div>
     <div className="preview-customer">
      <label>Customer Name</label>
      <input value={p.query} placeholder="Search name or mobile" onChange={e => p.setQuery(e.target.value)} />
      <select value={p.customerId} onChange={e => p.selectCustomer(e.target.value)}>
       <option value="">Select Customer</option>
       {results.map(c => <option value={c.id} key={c.id}>{c.name} · {c.phone}</option>)}
      </select>
      {p.query && <div className="customer-results">
       {results.slice(0, 5).map(c => <button key={c.id} onClick={() => { p.selectCustomer(c.id); p.setQuery(""); }}>{c.name} · {c.phone}</button>)}
       {!results.length && <span>No customer match</span>}
      </div>}
      <button className="new-customer-inline" onClick={p.onNewCustomer}>＋ Add customer</button>
      <div>{p.customerId || p.editingInvoice ? `${p.customerName} · ${p.phone || "No mobile"}` : "Select Customer"}
       <br />{p.address}{p.gst && <><br />GSTIN {p.gst}</>}
      </div>
     </div>
     <table className="preview-table">
      <thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead>
      <tbody>
       {p.items.map((x, i) => <tr key={i}><td>{x.name}<small>{x.net_weight}g {x.purity}</small></td><td>{x.qty}</td><td>{cash(x.rate)}</td><td>{cash((x.rate * x.net_weight + x.making + x.wastage) * x.qty)}</td></tr>)}
       {!p.items.length && <tr><td colSpan={4} className="preview-empty">No items added</td></tr>}
      </tbody>
     </table>
     <div className="preview-totals">
      <span>Subtotal <b>{cash(p.subtotal)}</b></span>
      <span>Discount <b>− {cash(p.discount)}</b></span>
      <span>Making Charges <b>{cash(p.making)}</b></span>
      <span>Wastage Charges <b>{cash(p.wastage)}</b></span>
      <span>GST ({p.taxRate || "0"}%) <b>{cash(p.tax)}</b></span>
      <strong>Grand Total <b>{cash(p.total)}</b></strong>
     </div>
     <div className="preview-thanks">Payment Mode: {p.payment}<br />Thank you for your purchase!</div>
    </div>
   </aside>
  </div><div className="counter-bottom"><section className="counter-pay"><b>Payment Mode</b><div>{["Cash","Card","UPI / Digital","Split Payment"].map(x=>{const v=x.startsWith("UPI")?"UPI":x.startsWith("Split")?"Split":x;return <button className={p.payment===v?"pay-selected":""} key={x} onClick={()=>p.setPayment(v)}><span>{x==="Cash"?"▣":x==="Card"?"▰":v==="UPI"?"◈":"↕"}</span>{x}</button>})}</div></section><section className="counter-received"><label>Received Amount<input type="number" min="0" value={p.received} onChange={e=>p.setReceived(Number(e.target.value))}/></label><label>Change<input readOnly value={cash(Math.max(0,p.received-p.total))}/></label></section><section className="counter-actions"><button onClick={p.onPrint}>▣<span>Print Receipt</span></button><button onClick={p.onSave}>▤<span>{p.editingInvoice?"Update Bill":"Save Bill"}</span></button><button onClick={()=>{setEditingItemIndex(null);setSelected(-1);p.setItems([]);p.setDiscount(0);p.setReceived(0);p.selectCustomer("");p.onNewBill()}}>✓<span>New Bill</span></button></section></div>
 </div>
}
