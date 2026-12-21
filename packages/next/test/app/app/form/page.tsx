import { createOrder } from '../actions';
export default function Form() {
  return <form action={async (f) => { 'use server'; await createOrder(f); }}><input name="x" defaultValue="1" /><button>go</button></form>;
}
