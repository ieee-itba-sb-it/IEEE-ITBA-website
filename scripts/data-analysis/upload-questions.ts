/**
 * Carga en el pool de preguntas de Data Analysis (events/DATA_ANALYSIS/questions) las preguntas de uno o más
 * Google Forms, sin repetir las que aparecen en varios.
 *
 * 1. Exportar cada form con la Forms API: forms.get desde el API Explorer
 *    (https://developers.google.com/workspace/forms/api/reference/rest/v1/forms/get) y guardar cada JSON en
 *    scripts/data-analysis/form-export/ (ignorada por git).
 *
 * 2. prepare: junta las preguntas de todos los forms, saca las repetidas, baja sus imágenes (las URLs que da Google
 *    vencen a los ~30 minutos) y arma questions.json, que se puede revisar o corregir a mano antes de subir:
 *      npx tsx scripts/data-analysis/upload-questions.ts prepare scripts/data-analysis/form-export/*.json
 *    Por defecto escribe en scripts/data-analysis/form-export/pool (--out <carpeta> para elegir otra).
 *
 * 3. upload: sube las imágenes al storage (Supabase) y crea cada pregunta con el id siguiente al último del pool.
 *      export GOOGLE_APPLICATION_CREDENTIALS="/tmp/key.json"   # o FIRESTORE_EMULATOR_HOST=localhost:8080 para local
 *      npx tsx scripts/data-analysis/upload-questions.ts upload scripts/data-analysis/form-export/pool --dry-run
 *      npx tsx scripts/data-analysis/upload-questions.ts upload scripts/data-analysis/form-export/pool
 *    Anota en uploaded.json (uploaded-emulator.json con el emulador) qué preguntas ya se cargaron, así correrlo
 *    de nuevo no las duplica. Las imágenes van siempre al Supabase real, también cuando Firestore es el emulador.
 */

import {createHash} from "node:crypto";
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
type FormOption = { value?: string; image?: FormImage; isOther?: boolean };
type FormItem = {
    itemId: string;
    title?: string;
    questionItem?: {
        question: {
            grading?: { correctAnswers?: { answers: { value: string }[] } };
            choiceQuestion?: { type: string; options: FormOption[] };
        };
        image?: FormImage;
    };
};
type Form = { info?: { title?: string }; items?: FormItem[] };

// Una pregunta como aparece en un form. La misma pregunta puede estar en varios forms
type Occurrence = {
    form: string;
    title: string;
    questionImage?: string;
    options: { value: string; image?: string; isCorrect: boolean }[];
};

// Las imágenes apuntan a archivos de la carpeta images/, relativos a questions.json
type PreparedImage = { file: string; alt?: string };
type PreparedQuestion = {
    // Identifica la pregunta entre corridas: sale del enunciado, las opciones y la respuesta correcta
    id: string;
    forms: string[];
    question: string;
    images: PreparedImage[];
    answers: { answer: string; image?: PreparedImage; isCorrect: boolean }[];
};

const EXTENSIONS: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp'
};
const CONTENT_TYPES = Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type]));

const normalize = (text: string): string => text.trim().replace(/\s+/g, ' ');

// Las opciones que son solo una imagen tienen como texto el link de imgur de donde salió: no le sirve al alumno
const optionText = (value: string, hasImage: boolean): string =>
    hasImage && /^https?:\/\/\S+$/.test(value.trim()) ? '' : normalize(value);

async function download(uri: string, dir: string, name: string): Promise<string> {
    const response = await fetch(uri);
    if (!response.ok) throw new Error(`no se pudo bajar ${name} (${response.status})`);
    const type = response.headers.get('content-type')?.split(';')[0] ?? '';
    const file = name + (EXTENSIONS[type] ?? '.png');
    writeFileSync(join(dir, file), Buffer.from(await response.arrayBuffer()));
    return `images/${file}`;
}

// Devuelve null (y explica por qué) cuando el ítem no es una pregunta que se pueda cargar
function toOccurrence(form: string, item: FormItem): Occurrence | null {
    const label = `${form} / ${item.itemId} (${normalize(item.title ?? 'sin título').slice(0, 50)})`;
    const question = item.questionItem?.question;
    if (!question?.choiceQuestion || question.choiceQuestion.type !== 'RADIO') {
        console.log(`Salteado ${label}: no es una pregunta de opción única`);
        return null;
    }
    const correct = new Set(question.grading?.correctAnswers?.answers.map(a => a.value) ?? []);
    // La opción "Otro" no tiene texto: el alumno escribe lo que quiere
    const options = question.choiceQuestion.options
        .filter((option): option is FormOption & { value: string } => !option.isOther && !!option.value)
        .map(option => ({value: option.value, image: option.image?.contentUri, isCorrect: correct.has(option.value)}));

    const correctCount = options.filter(o => o.isCorrect).length;
    if (!item.title?.trim() || correctCount === 0) {
        console.log(`Salteado ${label}: no tiene enunciado o respuesta correcta`);
        return null;
    }
    if (correctCount > 1) console.log(`Aviso ${label}: tiene ${correctCount} respuestas correctas`);
    return {form, title: item.title, questionImage: item.questionItem!.image?.contentUri, options};
}

// Dos preguntas son la misma si coinciden el enunciado, las opciones y cuáles son correctas. Las opciones que son
// imágenes se comparan por su link de imgur, que es el mismo en todos los forms
const questionKey = (occurrence: Occurrence): string => {
    const options = occurrence.options.map(o => `${o.isCorrect ? '*' : ''}${normalize(o.value)}`).sort();
    const key = JSON.stringify([normalize(occurrence.title), options]);
    return 'q-' + createHash('sha1').update(key).digest('hex').slice(0, 10);
};

// Baja las imágenes desde alguna de las apariciones de la pregunta: las URLs de un form pueden haber vencido
async function prepareQuestion(id: string, occurrences: Occurrence[], imagesDir: string): Promise<PreparedQuestion> {
    const errors: string[] = [];
    for (const occurrence of occurrences) {
        try {
            const images = occurrence.questionImage
                ? [{file: await download(occurrence.questionImage, imagesDir, `${id}-question`)}]
                : [];
            const answers = [];
            for (const [i, option] of occurrence.options.entries()) {
                const image = option.image ? {file: await download(option.image, imagesDir, `${id}-option-${i + 1}`)} : undefined;
                answers.push({answer: optionText(option.value, !!image), ...(image ? {image} : {}), isCorrect: option.isCorrect});
            }
            const forms = [...new Set(occurrences.map(o => o.form))];
            return {id, forms, question: normalize(occurrence.title), images, answers};
        } catch (error) {
            errors.push(`${occurrence.form}: ${(error as Error).message}`);
        }
    }
    throw new Error(errors.join('; '));
}

async function prepare(formPaths: string[], outDir: string): Promise<void> {
    const imagesDir = join(outDir, 'images');
    mkdirSync(imagesDir, {recursive: true});

    // Map para conservar el orden en que aparecen las preguntas
    const byKey = new Map<string, Occurrence[]>();
    for (const path of formPaths) {
        const form: Form = JSON.parse(readFileSync(path, 'utf-8'));
        const formName = normalize(form.info?.title ?? basename(path));
        for (const item of form.items ?? []) {
            const occurrence = toOccurrence(formName, item);
            if (!occurrence) continue;
            const key = questionKey(occurrence);
            byKey.set(key, [...(byKey.get(key) ?? []), occurrence]);
        }
    }

    const questions: PreparedQuestion[] = [];
    const failed: string[] = [];
    for (const [id, occurrences] of byKey) {
        try {
            const question = await prepareQuestion(id, occurrences, imagesDir);
            questions.push(question);
            console.log(`Preparada ${id} (en ${occurrences.length} form/s): ${question.question.slice(0, 60)}`);
        } catch (error) {
            failed.push(`${id} "${normalize(occurrences[0].title).slice(0, 60)}": ${(error as Error).message}`);
        }
    }

    writeFileSync(join(outDir, 'questions.json'), JSON.stringify(questions, null, 2) + '\n');
    const total = [...byKey.values()].reduce((sum, list) => sum + list.length, 0);
    console.log(`\n${questions.length} preguntas distintas (de ${total} en los forms) en ${join(outDir, 'questions.json')}`);
    if (failed.length) {
        console.log(`\nNo se pudieron bajar las imágenes de ${failed.length} pregunta/s. Las URLs vencen a los ~30 ` +
            `minutos: volvé a exportar esos forms y corré prepare de nuevo.\n  ` + failed.join('\n  '));
    }
}

async function upload(dir: string, dryRun: boolean): Promise<void> {
    const questions: PreparedQuestion[] = JSON.parse(readFileSync(join(dir, 'questions.json'), 'utf-8'));
    // Uno por destino: probar en el emulador no tiene que hacer que la carga en prod saltee las preguntas
    const uploadedPath = join(dir, process.env.FIRESTORE_EMULATOR_HOST ? 'uploaded-emulator.json' : 'uploaded.json');
    // id de la pregunta en questions.json -> id de la pregunta en el pool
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
        if (prepared.id in uploaded) {
            console.log(`Ya cargada ${prepared.id} como pregunta ${uploaded[prepared.id]}, se saltea`);
            continue;
        }

        const images = [];
        for (const [i, image] of prepared.images.entries()) {
            images.push(await uploadImage(image, `${prepared.id}-question-${i + 1}`));
        }
        const answers: Answer[] = [];
        for (const [i, answer] of prepared.answers.entries()) {
            const stored: Answer = {answer: answer.answer.trim(), isCorrect: answer.isCorrect, selected: false};
            if (answer.image) stored.image = await uploadImage(answer.image, `${prepared.id}-option-${i + 1}`);
            answers.push(stored);
        }

        // Mismo criterio que EventService.createDataAnalysisQuestion: el id siguiente al último, salteando los ocupados
        const last = await questionsRef.orderBy('id', 'desc').limit(1).get();
        const firstId = last.empty ? 1 : (last.docs[0].data() as Question).id + 1;
        const draft = {question: prepared.question, answers, ...(images.length ? {images} : {})};

        if (dryRun) {
            console.log(`(dry-run) ${prepared.id} -> pregunta ${firstId}:`, JSON.stringify(draft, null, 2));
            continue;
        }

        const id = await getFirestore().runTransaction(async transaction => {
            let id = firstId;
            while ((await transaction.get(questionsRef.doc(id.toString()))).exists) id++;
            const question: Question = {id, ...draft};
            transaction.set(questionsRef.doc(id.toString()), question);
            return id;
        });

        uploaded[prepared.id] = id;
        writeFileSync(uploadedPath, JSON.stringify(uploaded, null, 2) + '\n');
        console.log(`Cargada ${prepared.id} como pregunta ${id}`);
    }
}

const [command, ...args] = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outDir = outIndex >= 0 ? args.splice(outIndex, 2)[1] : undefined;
const paths = args.filter(arg => !arg.startsWith('--'));

if (command === 'prepare' && paths.length) {
    await prepare(paths, outDir ?? join(dirname(paths[0]), 'pool'));
} else if (command === 'upload' && paths.length === 1) {
    await upload(paths[0], args.includes('--dry-run'));
} else {
    console.error('Uso:\n' +
        '  npx tsx scripts/data-analysis/upload-questions.ts prepare <form.json> [<form.json> ...] [--out <carpeta>]\n' +
        '  npx tsx scripts/data-analysis/upload-questions.ts upload <carpeta con questions.json> [--dry-run]');
    process.exit(1);
}
