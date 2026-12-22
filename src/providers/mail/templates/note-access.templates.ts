import { escapeHtml, renderEmailLayout, RenderedEmail } from './layout'

const ACCESS_LABEL: Record<string, string> = { read: 'lectura', write: 'edición' }

/** To the approvers. They can already see the note, so its title is fine to include. */
export function accessRequestTemplate(input: {
  requesterName: string
  requesterEmail: string
  noteTitle: string
  access: string
  message?: string
  link: string
}): RenderedEmail {
  const who = escapeHtml(input.requesterName)
  const title = escapeHtml(input.noteTitle)
  const access = ACCESS_LABEL[input.access] ?? input.access
  const message = input.message ? `<br><br>Mensaje:<br><em>${escapeHtml(input.message)}</em>` : ''
  return {
    subject: `${input.requesterName} pide acceso a "${input.noteTitle}"`,
    html: renderEmailLayout({
      preheader: `Solicitud de acceso de ${access}`,
      bodyHtml: `<strong>${who}</strong> (${escapeHtml(input.requesterEmail)}) pide acceso de <strong>${access}</strong> a la nota <strong>${title}</strong>.${message}`,
      action: { label: 'Revisar solicitud', href: input.link },
      footnoteHtml: 'Abre la nota y entra en "Compartir" para aprobarla o rechazarla.',
    }),
    text: `${input.requesterName} (${input.requesterEmail}) pide acceso de ${access} a la nota "${input.noteTitle}".${
      input.message ? `\n\nMensaje:\n${input.message}` : ''
    }\n\nRevísala en: ${input.link}`,
  }
}

/** To the requester. On a rejection they still cannot see the note, so its title is left out. */
export function accessDecisionTemplate(input: {
  approved: boolean
  noteTitle?: string
  access: string
  link: string
}): RenderedEmail {
  const access = ACCESS_LABEL[input.access] ?? input.access
  if (!input.approved) {
    return {
      subject: 'Tu solicitud de acceso fue rechazada',
      html: renderEmailLayout({
        preheader: 'Solicitud de acceso rechazada',
        bodyHtml:
          'Tu solicitud de acceso a una nota fue rechazada. Si crees que es un error, habla con quien te compartió el enlace.',
      }),
      text: 'Tu solicitud de acceso a una nota fue rechazada. Si crees que es un error, habla con quien te compartió el enlace.',
    }
  }
  const title = escapeHtml(input.noteTitle ?? 'la nota')
  return {
    subject: `Ya tienes acceso a "${input.noteTitle ?? 'la nota'}"`,
    html: renderEmailLayout({
      preheader: `Acceso de ${access} concedido`,
      bodyHtml: `Te concedieron acceso de <strong>${access}</strong> a <strong>${title}</strong>.`,
      action: { label: 'Abrir nota', href: input.link },
    }),
    text: `Te concedieron acceso de ${access} a "${input.noteTitle ?? 'la nota'}": ${input.link}`,
  }
}
