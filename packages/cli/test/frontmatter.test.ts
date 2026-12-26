import { describe, expect, it } from 'vitest'
import { frontmatterOf } from '../src/frontmatter.js'

describe('frontmatterOf', () => {
  it('gives the fields between the opening line and a line that is only ---, and the body under it', () => {
    const text = '---\nname: shipper\ndescription: Ships.\n---\n\nShips the order.\n'
    // The fields keep the line ending before the closing marker; the body is trimmed.
    expect(frontmatterOf(text)).toEqual({ fields: 'name: shipper\ndescription: Ships.\n', body: 'Ships the order.' })
  })

  it('a line that is only ... closes the block too, and a file with CRLF endings or spaces after the marker reads the same', () => {
    expect(frontmatterOf('---\r\nname: a\r\n...\r\nbody\r\n')).toEqual({ fields: 'name: a\r\n', body: 'body' })
    expect(frontmatterOf('--- \nname: a\n---  \nbody')).toEqual({ fields: 'name: a\n', body: 'body' })
  })

  it('undefined when the file does not open with the marker, or the block never closes', () => {
    expect(frontmatterOf('name: a\n---\nbody')).toBeUndefined()
    expect(frontmatterOf('--- \nname: a\nbody')).toBeUndefined()
    expect(frontmatterOf('')).toBeUndefined()
  })
})
