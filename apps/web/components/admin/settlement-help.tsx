'use client';

import { useRef, useState, type ReactNode } from 'react';
import { CircleHelp } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export function SettlementHelp({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const touchedWhileOpen = useRef(false);
  return <Tooltip open={open} onOpenChange={setOpen}>
    <TooltipTrigger asChild>
      <button type="button" aria-label={`${label} 도움말`} aria-expanded={open}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        onPointerDown={(event) => { touchedWhileOpen.current = event.pointerType === 'touch' && open; }}
        onClick={(event) => { event.preventDefault(); setOpen(!touchedWhileOpen.current); touchedWhileOpen.current = false; }}>
        <CircleHelp aria-hidden="true" className="size-4" />
      </button>
    </TooltipTrigger>
    <TooltipContent side="top" sideOffset={4} collisionPadding={12}
      className="max-w-[min(19rem,calc(100vw-2rem))] whitespace-normal break-keep text-left text-sm leading-5">{children}</TooltipContent>
  </Tooltip>;
}

export function SettlementHeading({ title, help }: { title: string; help: string }) {
  return <div className="flex items-center gap-1"><h2 className="text-lg font-semibold">{title}</h2>
    <SettlementHelp label={title}>{help}</SettlementHelp></div>;
}
