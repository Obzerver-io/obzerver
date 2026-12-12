// 0.28.1: marks what is part of Obzerver Plus (shown where the server has Plus).
export function PlusTag({ className = '' }: { className?: string }) {
  return <span className={`inline-flex items-center h-[15px] px-1.5 rounded-[4px] text-[9.5px] font-semibold uppercase tracking-wide bg-[rgba(255,61,127,.16)] text-[#ff7aa6] ${className}`}>Plus</span>;
}
