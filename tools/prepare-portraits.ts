import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import ts from 'typescript'

const root = process.cwd()
const catalog = path.join(root, 'src/characters/index.ts')
const parse = async (file: string) =>
  ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest, true)
const registry = await parse(catalog)

// Read the same one-file character definitions used by the app. No second catalog.
for (const statement of registry.statements) {
  if (
    !ts.isImportDeclaration(statement) ||
    statement.importClause?.isTypeOnly ||
    !ts.isStringLiteral(statement.moduleSpecifier)
  ) {
    continue
  }

  const file = path.resolve(path.dirname(catalog), statement.moduleSpecifier.text)
  const definition = await parse(file)
  const imports = new Map<string, string>()
  let settings: ts.ObjectLiteralExpression | undefined

  for (const node of definition.statements) {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.name &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.set(
        node.importClause.name.text,
        path.resolve(path.dirname(file), node.moduleSpecifier.text),
      )
    }

    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        if (declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)) {
          settings = declaration.initializer
        }
      }
    }
  }

  if (!settings) {
    throw new Error(`No character definition in ${file}`)
  }

  const fields = new Map<string, string>()

  for (const property of settings.properties) {
    if (ts.isShorthandPropertyAssignment(property)) {
      fields.set(property.name.text, imports.get(property.name.text) ?? '')
    } else if (
      ts.isPropertyAssignment(property) &&
      ts.isIdentifier(property.name) &&
      ts.isStringLiteral(property.initializer)
    ) {
      fields.set(property.name.text, property.initializer.text)
    }
  }

  const id = fields.get('id')
  const source = fields.get('portrait')
  const fit = fields.get('portraitFit')
  const background = fields.get('background')

  if (!id || !/^[a-z0-9-]+$/.test(id) || !source || !background) {
    throw new Error(`Invalid portrait definition in ${file}`)
  }

  const metadata = await sharp(source).metadata()

  if (!metadata.width || !metadata.height) {
    throw new Error(`Missing portrait dimensions for ${id}`)
  }

  for (const [width, height] of [
    [368, 448],
    [410, 502],
  ]) {
    let image = sharp(source)

    if (fit === 'contain') {
      image = image.resize(width, height, { fit: 'contain', background })
    } else if (fit === 'cover') {
      const scale = Math.max(width / metadata.width, height / metadata.height)
      const scaledWidth = Math.ceil(metadata.width * scale)
      const scaledHeight = Math.ceil(metadata.height * scale)
      const position = fields.get('portraitPosition') ?? 'center'
      const vertical =
        position === 'center' ? 0.5 : Number(position.split(' ')[1]?.replace('%', '')) / 100

      if (!Number.isFinite(vertical) || vertical < 0 || vertical > 1) {
        throw new Error(`Unsupported portrait position for ${id}: ${position}`)
      }

      image = image.resize(scaledWidth, scaledHeight).extract({
        left: Math.round((scaledWidth - width) / 2),
        top: Math.round((scaledHeight - height) * vertical),
        width,
        height,
      })
    } else {
      throw new Error(`Unsupported portrait fit for ${id}: ${fit}`)
    }

    const output = path.join(root, `src/characters/${id}/images/${width}x${height}/portrait.jpg`)
    const bytes = await image.flatten({ background }).jpeg({ quality: 94 }).toBuffer()

    await mkdir(path.dirname(output), { recursive: true })
    let previous: Buffer | undefined

    try {
      previous = await readFile(output)
    } catch {
      // First preparation of this catalog entry.
    }

    if (!previous?.equals(bytes)) {
      await writeFile(output, bytes)
    }
  }

  console.info(`Prepared ${id} for AMOLED 1.8 and 2.06`)
}
