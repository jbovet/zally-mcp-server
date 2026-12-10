import { ApiLinterService } from './apiLinterService'
import { ApiLinterRepository } from '../repositories/apiLinterRepository'
import { AppLogger } from '../utils/logger'
import { LinterResult, Violation } from '../models/apiLinter'

describe('ApiLinterService.formatLinterResults', () => {
    const service = new ApiLinterService(
        {} as ApiLinterRepository,
        { debug: jest.fn() } as unknown as AppLogger
    )

    const violation = (
        title: string,
        violation_type: string | undefined
    ): Violation =>
        ({
            title,
            description: `${title} description`,
            violation_type,
            rule_link: 'https://rules/1',
            paths: [`/${title}`],
        }) as Violation

    const format = (violations: Violation[]) =>
        service.formatLinterResults({
            external_id: 'ext-1',
            message: '',
            violations,
            violations_count: new Map(),
        } as LinterResult)

    /** The title of every violation listed in the text. */
    const listed = (text: string) =>
        [...text.matchAll(/^ {2}\d+\. \[([^\]]+)\]/gm)].map((match) => match[1])

    it('says the specification is valid without violations', () => {
        expect(format([])).toBe(
            '✅ API Specification is valid! No issues found.'
        )
    })

    it('lists violations by severity, most severe first', () => {
        const text = format([
            violation('hint', 'HINT'),
            violation('may', 'MAY'),
            violation('should', 'SHOULD'),
            violation('must-1', 'MUST'),
            violation('must-2', 'MUST'),
        ])

        expect(text).toMatch(/^❌ Found 5 issues in API specification:\n\n/)
        expect(text).toContain(
            '🔴 2 MUST violations\n' +
                '  1. [must-1] must-1 description at /must-1\n' +
                '  2. [must-2] must-2 description at /must-2\n'
        )
        expect(text).toContain('🟠 1 SHOULD violation\n')
        expect(text).toContain('🟡 1 MAY violation\n')
        expect(text).toContain('🔵 1 HINT\n')
        expect(listed(text)).toEqual([
            'must-1',
            'must-2',
            'should',
            'may',
            'hint',
        ])
        expect(text).toMatch(/\nValidation timestamp: \S+$/)
    })

    it('lists violations without a type or with an unknown type under other', () => {
        // The reproduction: Zally returned 2 violations, 1 was listed
        const text = format([
            violation('known', 'MUST'),
            violation('untyped', undefined),
        ])

        expect(text).toContain('Found 2 issues')
        expect(listed(text)).toEqual(['known', 'untyped'])
        expect(text).toContain(
            '⚪ 1 other violation\n' +
                '  1. [untyped] untyped description at /untyped\n'
        )
    })

    it('lists as many violations as it counts, whatever their types', () => {
        const violations = [
            violation('a', 'MUST'),
            violation('b', ''),
            violation('c', 'ERROR'),
            violation('d', null as unknown as string),
            violation('e', 'OTHER'),
            violation('f', 'should'),
        ]

        const text = format(violations)

        expect(text).toContain(`Found ${violations.length} issues`)
        expect(listed(text)).toHaveLength(violations.length)
        // Types are matched without regard to case
        expect(text).toContain('🟠 1 SHOULD violation\n  1. [f]')
        expect(text).toContain('⚪ 4 other violations\n')
    })
})
