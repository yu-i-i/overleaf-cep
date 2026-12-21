// The template edit endpoint accepts only the fields of the template edit form
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sinon from 'sinon'

const MODULE_PATH = '../../../app/src/TemplateGalleryManager.mjs'
const APP = '../../../../../app/src'

describe('TemplateGalleryManager.editTemplate', function () {
  beforeEach(async function (ctx) {
    vi.resetModules()

    ctx.templateId = 'cccccccccccccccccccccccc'
    ctx.ownerId = 'dddddddddddddddddddddddd'
    ctx.template = {
      name: 'Old title',
      category: '/templates/all',
      language: 'en_GB',
      license: 'cc_by_4.0',
      descriptionMD: 'Old description',
      authorMD: 'Old author',
      owner: ctx.ownerId,
      version: 3,
      mainFile: 'main.tex',
      compiler: 'pdflatex',
      imageName: 'texlive-full:2025.1',
      save: sinon.stub().resolves(),
    }
    ctx.Template = {
      findById: sinon.stub().resolves(ctx.template),
      findOne: sinon.stub().returns({ exec: sinon.stub().resolves(null) }),
    }
    ctx.TemplateGalleryHelper = {
      validateTemplateInput: sinon.stub(),
      renderTemplateHtmlFields: sinon.stub().callsFake(async updates => {
        if (updates.descriptionMD !== undefined) updates.description = '<p>description</p>'
        if (updates.authorMD !== undefined) updates.author = '<p>author</p>'
      }),
      uploadTemplateAssets: sinon.stub(),
      deleteTemplateAssets: sinon.stub(),
      canUserOverrideTemplate: sinon.stub(),
      generateTemplateData: sinon.stub(),
    }

    vi.doMock('@overleaf/settings', () => ({
      default: {
        templateLinks: [
          { name: 'Theses', url: '/templates/thesis', description: '' },
          { name: 'All templates', url: '/templates/all', description: '' },
        ],
        languages: [
          { code: 'en', name: 'English' },
          { code: 'en_GB', dic: 'en_GB', name: 'English (British)' },
          { code: 'de', dic: 'de_DE', name: 'German' },
        ],
      },
    }))
    vi.doMock('@overleaf/fetch-utils', () => ({ fetchStreamWithResponse: sinon.stub() }))
    vi.doMock('../../../app/src/models/Template.mjs', () => ({ Template: ctx.Template }))
    vi.doMock('../../../app/src/TemplateGalleryHelper.mjs', () => ctx.TemplateGalleryHelper)
    vi.doMock('../../../app/src/CleanHtml.mjs', () => ({ cleanHtml: sinon.stub() }))
    vi.doMock(`${APP}/Features/Errors/Errors.js`, async () => {
      const OError = (await import('@overleaf/o-error')).default
      class InvalidNameError extends OError {}
      return { default: { InvalidNameError }, OError }
    })

    ctx.Errors = (await import(`${APP}/Features/Errors/Errors.js`)).default
    ctx.TemplateErrors = await import('../../../app/src/TemplateErrors.mjs')
    ctx.TemplateGalleryManager = (await import(MODULE_PATH)).default
  })

  function edit(ctx, updates) {
    return ctx.TemplateGalleryManager.editTemplate({ templateId: ctx.templateId, updates })
  }

  async function expectRejected(ctx, updates) {
    await expect(edit(ctx, updates)).rejects.toBeInstanceOf(ctx.Errors.InvalidNameError)
    expect(ctx.Template.findById.called).to.equal(false)
    expect(ctx.template.save.called).to.equal(false)
    expect(ctx.template.owner).to.equal(ctx.ownerId)
    expect(ctx.template.version).to.equal(3)
  }

  it('updates the fields of the edit form', async function (ctx) {
    const result = await edit(ctx, {
      name: 'New title',
      category: '/templates/thesis',
      language: 'de',
      license: 'cc_by_sa_4.0',
      descriptionMD: 'New description',
      authorMD: 'New author',
    })
    expect(ctx.TemplateGalleryHelper.validateTemplateInput.calledOnce).to.equal(true)
    expect(ctx.template.save.calledOnce).to.equal(true)
    expect(ctx.template.name).to.equal('New title')
    expect(ctx.template.category).to.equal('/templates/thesis')
    expect(ctx.template.language).to.equal('de')
    expect(ctx.template.license).to.equal('cc_by_sa_4.0')
    expect(ctx.template.description).to.equal('<p>description</p>')
    expect(ctx.template.author).to.equal('<p>author</p>')
    expect(ctx.template.lastUpdated).to.be.instanceOf(Date)
    expect(Object.keys(result).sort()).to.deep.equal([
      'author', 'authorMD', 'category', 'description', 'descriptionMD',
      'language', 'lastUpdated', 'license', 'name',
    ])
  })

  it('updates a single field', async function (ctx) {
    await edit(ctx, { license: 'mit' })
    expect(ctx.template.license).to.equal('mit')
    expect(ctx.template.name).to.equal('Old title')
    expect(ctx.template.save.calledOnce).to.equal(true)
  })

  it('rejects owner and writes nothing', async function (ctx) {
    await expectRejected(ctx, { name: 'New title', owner: 'eeeeeeeeeeeeeeeeeeeeeeee' })
  })

  for (const field of ['version', 'mainFile', 'compiler', 'imageName', 'description', 'author', 'lastUpdated', '_id']) {
    it(`rejects ${field}`, async function (ctx) {
      await expectRejected(ctx, { [field]: 'x' })
    })
  }

  it('rejects a __proto__ key', async function (ctx) {
    await expectRejected(ctx, JSON.parse('{"__proto__": {"owner": "eeeeeeeeeeeeeeeeeeeeeeee"}}'))
  })

  it('rejects a non-string value', async function (ctx) {
    await expectRejected(ctx, { name: { $ne: null } })
    await expectRejected(ctx, { category: ['/templates/thesis'] })
    await expectRejected(ctx, { language: null })
  })

  it('rejects a non-object body', async function (ctx) {
    await expectRejected(ctx, [])
    await expectRejected(ctx, null)
    await expectRejected(ctx, 'name=x')
  })

  it('rejects a category that is not configured', async function (ctx) {
    await expectRejected(ctx, { category: '/templates/other' })
    await expectRejected(ctx, { category: 'thesis' })
  })

  it('rejects a language that is not configured', async function (ctx) {
    await expectRejected(ctx, { language: 'xx' })
  })

  it('accepts an empty language (spell check off)', async function (ctx) {
    await edit(ctx, { language: '' })
    expect(ctx.template.language).to.equal('')
    expect(ctx.template.save.calledOnce).to.equal(true)
  })

  it('still reports a name conflict', async function (ctx) {
    ctx.Template.findOne.returns({ exec: sinon.stub().resolves({ owner: 'ffffffffffffffffffffffff' }) })
    await expect(edit(ctx, { name: 'Taken title' })).rejects.toBeInstanceOf(
      ctx.TemplateErrors.TemplateNameConflictError
    )
    expect(ctx.template.save.called).to.equal(false)
  })
})
