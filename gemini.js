import { GoogleGenerativeAI } from '@google/generative-ai';
import { GoogleAIFileManager } from '@google/generative-ai/server';

const apiKey = process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(apiKey);
const fileManager = new GoogleAIFileManager(apiKey);

export async function analyzeVideoAndGenerateCopy(filePath, mimeType = 'video/mp4') {
  console.log('Subiendo video a Gemini File API...');
  
  const uploadResult = await fileManager.uploadFile(filePath, {
    mimeType: mimeType,
    displayName: 'Reel Clip',
  });

  const fileName = uploadResult.file.name;
  let file = await fileManager.getFile(fileName);
  while (file.state === 'PROCESSING') {
    await new Promise((r) => setTimeout(r, 2500));
    file = await fileManager.getFile(fileName);
  }

  if (file.state === 'FAILED') {
    throw new Error('El procesamiento del video falló en los servidores de Gemini.');
  }

  const model = genAI.getGenerativeModel({ model: 'gemini-3.6-flash' });

  const prompt = `Analiza este video. Escribe DIRECTAMENTE el texto final para el Reel en español.
Estructura:
1. Gancho llamativo en la primera línea.
2. Cuerpo breve de 2 a 3 líneas.
3. Llamada a la acción (CTA).
4. Bloque de 8-12 hashtags relevantes (#ejemplo).

REGLA ESTRICTA: No incluyas introducciones ni saludos como "Aquí tienes" o comillas. Solo el texto final.`;

  const result = await model.generateContent([
    {
      fileData: {
        mimeType: file.mimeType,
        fileUri: file.uri,
      },
    },
    { text: prompt },
  ]);

  try {
    await fileManager.deleteFile(fileName);
  } catch (e) {}

  let text = result.response.text().trim();
  // Limpieza de introducciones comunes
  text = text.replace(/^(¡?aquí tienes.*?:?\n*|claro.*?:?\n*|propuesta.*?:?\n*)/gi, '').trim();
  return text;
}