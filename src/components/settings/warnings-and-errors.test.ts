import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import en from '@app-messages'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'

const locales = [
  { messages: en, permanent: 'permanently', chats: ['conversations', 'messages'] },
  { messages: es, permanent: 'permanentemente', chats: ['conversaciones', 'mensajes'] },
  { messages: pt, permanent: 'permanentemente', chats: ['conversas', 'mensagens'] },
  { messages: ko, permanent: '영구', chats: ['대화', '메시지'] },
]

describe('delete confirmations', () => {
  it('says a pipeline takes its deals with it, in every language', () => {
    for (const { messages, permanent } of locales) {
      expect(messages.Pipelines.settings.deletePipelineDesc).toContain(permanent)
    }
  })

  it('says contacts take their conversations and messages, in every language', () => {
    for (const { messages, permanent, chats } of locales) {
      const { deleteContactDesc, deleteBulkDesc } = messages.Contacts.page
      expect(deleteContactDesc).toContain('{name}')
      expect(deleteBulkDesc).toContain('{count}')
      for (const text of [deleteContactDesc, deleteBulkDesc]) {
        for (const word of [permanent, ...chats]) expect(text).toContain(word)
      }
    }
  })
})

describe('settings errors', () => {
  it('have no room for raw Auth text', () => {
    for (const { messages } of locales) {
      expect(messages.Settings.profile.passwordUpdateFailed).not.toContain('{')
      expect(messages.Settings.profile.signOutFailed).not.toContain('{')
    }
  })

  it.each(['password-form', 'sessions-card', 'template-manager'])(
    '%s never puts an unvetted error message on screen',
    (name) => {
      const source = readFileSync(`src/components/settings/${name}.tsx`, 'utf8')
      expect(source).not.toMatch(/\b(err|error|updateError)\.message\b/)
    },
  )
})
