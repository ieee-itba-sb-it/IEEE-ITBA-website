/**
 * Carga en el pool de preguntas de Data Analysis (events/DATA_ANALYSIS/questions) las preguntas de un Google Forms.
 *
 * 1. Exportar el form con la Forms API: forms.get desde el API Explorer
 *    (https://developers.google.com/workspace/forms/api/reference/rest/v1/forms/get) y guardar el JSON en
 *    scripts/data-analysis/form-export/ (ignorada por git).
 *
 * 2. prepare: baja todas las imágenes (las URLs que da Google vencen a los ~30 minutos) y arma questions.json,
 *    que se puede revisar o corregir a mano antes de subir. Se corre apenas se exporta el form:
 *      npx tsx scripts/data-analysis/upload-questions.ts prepare scripts/data-analysis/form-export/form.json
 *
 * 3. upload: sube las imágenes al storage (Supabase) y crea cada pregunta con el id siguiente al último del pool.
 *      export GOOGLE_APPLICATION_CREDENTIALS="/tmp/key.json"   # o FIRESTORE_EMULATOR_HOST=localhost:8080 para local
 *      npx tsx scripts/data-analysis/upload-questions.ts upload scripts/data-analysis/form-export/form --dry-run
 *      npx tsx scripts/data-analysis/upload-questions.ts upload scripts/data-analysis/form-export/form
 *    Anota en uploaded.json (uploaded-emulator.json con el emulador) qué ítems del form ya se cargaron, así correrlo
 *    de nuevo no los duplica.
 *    Las imágenes van siempre al Supabase real, también cuando Firestore es el emulador.
 */

import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {basename, dirname, extname, join} from "node:path";
import {initializeApp} from "firebase-admin/app";
import {getFirestore} from "firebase-admin/firestore";
// Solo el cliente de storage: createClient de supabase-js también levanta realtime, que en Node 18 no tiene WebSocket
import {StorageClient} from "@supabase/storage-js";
import {supabaseAnonKey, supabaseBucket, supabaseUrl} from "../../src/app/secrets";
import {Answer, Question} from "../../src/app/shared/models/event/data_analysis/exams";

// Misma carpeta que usa el editor de preguntas del admin (EventService.questionImagesFolder)
const QUESTION_IMAGES_FOLDER = 'data-analysis/questions';

// Lo que usa este script del JSON de forms.get
type FormImage = { contentUri: string };
type FormItem = {
    itemId: string;
    title?: string;
    questionItem?: {
        question: {
            grading?: { correctAnswers?: { answers: { value: string }[] } };
            choiceQuestion?: { type: string; options: { value: string; image?: FormImage }[] };
        };
        image?: FormImage;
    };
};
type Form = { items: FormItem[] };

// Las imágenes apuntan a archivos de la carpeta images/, relativos a questions.json
type PreparedImage = { file: string; alt?: string };
type PreparedQuestion = {
    itemId: string;
    question: string;
    images: PreparedImage[];
    answers: { answer: string; image?: PreparedImage; isCorrect: boolean }[];
};

const EXTENSIONS: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp'
};
const CONTENT_TYPES = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));

async function download(uri: string, dir: string, name: string): Promise<string> {
    const response = await fetch(uri);
    if (!response.ok) {
        throw new Error(`No se pudo bajar ${name} (${response.status}). Si pasaron más de ~30 minutos desde que ` +
            `se exportó el form, las URLs vencieron: volvé a exportarlo`);
    }
    const type = response.headers.get('content-type')?.split(';')[0] ?? '';
    const file = name + (EXTENSIONS[type] ?? '.png');
    writeFileSync(join(dir, file), Buffer.from(await response.arrayBuffer()));
    return `images/${file}`;
}

// Las opciones que son solo una imagen tienen como texto el link de imgur de donde salió: no le sirve al alumno
const optionText = (value: string, hasImage: boolean): string =>
    hasImage && /^https?:\/\/\S+$/.test(value.trim()) ? '' : value.trim();

async function prepare(formPath: string): Promise<void> {
    const form: Form = JSON.parse(readFileSync(formPath, 'utf-8'));
    const outDir = join(dirname(formPath), basename(formPath, extname(formPath)));
    const imagesDir = join(outDir, 'images');
    mkdirSync(imagesDir, {recursive: true});

    const questions: PreparedQuestion[] = [];
    for (const item of form.items) {
        const choice = item.questionItem?.question.choiceQuestion;
        if (!choice || choice.type !== 'RADIO') {
            console.log(`Salteado ${item.itemId}: no es una pregunta de opción única (${item.title ?? 'sin título'})`);
            continue;
        }

        const correct = new Set(item.questionItem!.question.grading?.correctAnswers?.answers.map(a => a.value) ?? []);
        const answers = [];
        for (const [i, option] of choice.options.entries()) {
            const image = option.image
                ? {file: await download(option.image.contentUri, imagesDir, `${item.itemId}-option-${i + 1}`)}
                : undefined;
            answers.push({answer: optionText(option.value, !!image), ...(image ? {image} : {}), isCorrect: correct.has(option.value)});
        }

        const correctCount = answers.filter(a => a.isCorrect).length;
        if (correctCount !== 1) {
            throw new Error(`La pregunta ${item.itemId} tiene ${correctCount} respuestas correctas, tiene que tener 1`);
        }

        const questionImage = item.questionItem!.image;
        questions.push({
            itemId: item.itemId,
            question: (item.title ?? '').trim(),
            images: questionImage ? [{file: await download(questionImage.contentUri, imagesDir, `${item.itemId}-question`)}] : [],
            answers
        });
        console.log(`Preparada ${item.itemId}: ${questions.at(-1)!.question.slice(0, 70)}`);
    }

    writeFileSync(join(outDir, 'questions.json'), JSON.stringify(questions, null, 2) + '\n');
    console.log(`\n${questions.length} preguntas en ${join(outDir, 'questions.json')}`);
}

async function upload(dir: string, dryRun: boolean): Promise<void> {
    const questions: PreparedQuestion[] = JSON.parse(readFileSync(join(dir, 'questions.json'), 'utf-8'));
    // Uno por destino: probar en el emulador no tiene que hacer que la carga en prod saltee las preguntas
    const uploadedPath = join(dir, process.env.FIRESTORE_EMULATOR_HOST ? 'uploaded-emulator.json' : 'uploaded.json');
    // itemId del form -> id de la pregunta en el pool
    const uploaded: Record<string, number> = existsSync(uploadedPath) ? JSON.parse(readFileSync(uploadedPath, 'utf-8')) : {};

    initializeApp({projectId: 'ieeeitba'});
    const questionsRef = getFirestore().collection('events').doc('DATA_ANALYSIS').collection('questions');
    const storage = new StorageClient(`${supabaseUrl}/storage/v1`, {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`
    }).from(supabaseBucket);

    const uploadImage = async (image: PreparedImage, name: string): Promise<{ url: string; alt?: string }> => {
        const path = `${QUESTION_IMAGES_FOLDER}/${Date.now()}-${name}${extname(image.file)}`;
        if (dryRun) return {url: `(dry-run) ${path}`};
        const {error} = await storage.upload(path, readFileSync(join(dir, image.file)), {
            contentType: CONTENT_TYPES[extname(image.file)] ?? 'image/png',
            upsert: true
        });
        if (error) throw new Error(`No se pudo subir ${image.file}: ${error.message}`);
        const url = storage.getPublicUrl(path).data.publicUrl;
        return image.alt?.trim() ? {url, alt: image.alt.trim()} : {url};
    };

    for (const prepared of questions) {
        if (prepared.itemId in uploaded) {
            console.log(`Ya cargada ${prepared.itemId} como pregunta ${uploaded[prepared.itemId]}, se saltea`);
            continue;
        }

        const images = [];
        for (const [i, image] of prepared.images.entries()) {
            images.push(await uploadImage(image, `${prepared.itemId}-question-${i + 1}`));
        }
        const answers: Answer[] = [];
        for (const [i, answer] of prepared.answers.entries()) {
            const stored: Answer = {answer: answer.answer.trim(), isCorrect: answer.isCorrect, selected: false};
            if (answer.image) stored.image = await uploadImage(answer.image, `${prepared.itemId}-option-${i + 1}`);
            answers.push(stored);
        }

        // Mismo criterio que EventService.createDataAnalysisQuestion: el id siguiente al último, salteando los ocupados
        const last = await questionsRef.orderBy('id', 'desc').limit(1).get();
        const firstId = last.empty ? 1 : (last.docs[0].data() as Question).id + 1;
        const draft = {question: prepared.question, answers, ...(images.length ? {images} : {})};

        if (dryRun) {
            console.log(`(dry-run) ${prepared.itemId} -> pregunta ${firstId}:`, JSON.stringify(draft, null, 2));
            continue;
        }

        const id = await getFirestore().runTransaction(async transaction => {
            let id = firstId;
            while ((await transaction.get(questionsRef.doc(id.toString()))).exists) id++;
            const question: Question = {id, ...draft};
            transaction.set(questionsRef.doc(id.toString()), question);
            return id;
        });

        uploaded[prepared.itemId] = id;
        writeFileSync(uploadedPath, JSON.stringify(uploaded, null, 2) + '\n');
        console.log(`Cargada ${prepared.itemId} como pregunta ${id}`);
    }
}

const [command, path, ...flags] = process.argv.slice(2);
if (command === 'prepare' && path) {
    await prepare(path);
} else if (command === 'upload' && path) {
    await upload(path, flags.includes('--dry-run'));
} else {
    console.error('Uso:\n' +
        '  npx tsx scripts/data-analysis/upload-questions.ts prepare <form.json>\n' +
        '  npx tsx scripts/data-analysis/upload-questions.ts upload <carpeta con questions.json> [--dry-run]');
    process.exit(1);
}
